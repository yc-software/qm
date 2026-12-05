use super::*;
use std::cell::{Cell, OnceCell};
use std::rc::Rc;
use windows::core::{Interface, BSTR};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, SAFEARRAY};
use windows::Win32::System::Ole::{SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound};
use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_ARRAY, VT_BOOL, VT_BSTR, VT_I4, VT_R8, VT_UNKNOWN};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GetDesktopWindow, GetWindowLongPtrW, GWL_STYLE};

const PROPERTIES: &[UIA_PROPERTY_ID] = &[
    UIA_RuntimeIdPropertyId,
    UIA_ControlTypePropertyId,
    UIA_NamePropertyId,
    UIA_AutomationIdPropertyId,
    UIA_ClassNamePropertyId,
    UIA_HelpTextPropertyId,
    UIA_FullDescriptionPropertyId,
    UIA_IsEnabledPropertyId,
    UIA_HasKeyboardFocusPropertyId,
    UIA_IsOffscreenPropertyId,
    UIA_IsPasswordPropertyId,
    UIA_BoundingRectanglePropertyId,
    UIA_ProcessIdPropertyId,
    UIA_NativeWindowHandlePropertyId,
    UIA_FrameworkIdPropertyId,
    UIA_HeadingLevelPropertyId,
    UIA_IsInvokePatternAvailablePropertyId,
    UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId,
    UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId,
    UIA_IsRangeValuePatternAvailablePropertyId,
    UIA_IsScrollItemPatternAvailablePropertyId,
    UIA_IsScrollPatternAvailablePropertyId,
    UIA_IsTextPatternAvailablePropertyId,
    UIA_IsLegacyIAccessiblePatternAvailablePropertyId,
    UIA_ToggleToggleStatePropertyId,
    UIA_SelectionItemIsSelectedPropertyId,
    UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_ValueIsReadOnlyPropertyId,
    UIA_ValueValuePropertyId,
    UIA_RangeValueValuePropertyId,
    UIA_RangeValueIsReadOnlyPropertyId,
    UIA_LegacyIAccessibleDefaultActionPropertyId,
];
const ROLES: &[(UIA_CONTROLTYPE_ID, &str)] = &[
    (UIA_ButtonControlTypeId, "AXButton"),
    (UIA_HeaderItemControlTypeId, "AXButton"),
    (UIA_TextControlTypeId, "AXStaticText"),
    (UIA_CheckBoxControlTypeId, "AXCheckBox"),
    (UIA_RadioButtonControlTypeId, "AXRadioButton"),
    (UIA_TabItemControlTypeId, "AXRadioButton"),
    (UIA_ListControlTypeId, "AXList"),
    (UIA_ListItemControlTypeId, "AXRow"),
    (UIA_DataItemControlTypeId, "AXRow"),
    (UIA_TreeControlTypeId, "AXOutline"),
    (UIA_TreeItemControlTypeId, "AXRow"),
    (UIA_MenuControlTypeId, "AXMenu"),
    (UIA_MenuBarControlTypeId, "AXMenuBar"),
    (UIA_MenuItemControlTypeId, "AXMenuItem"),
    (UIA_TabControlTypeId, "AXTabGroup"),
    (UIA_HyperlinkControlTypeId, "AXLink"),
    (UIA_ImageControlTypeId, "AXImage"),
    (UIA_WindowControlTypeId, "AXWindow"),
    (UIA_ScrollBarControlTypeId, "AXScrollBar"),
    (UIA_SliderControlTypeId, "AXSlider"),
    (UIA_ProgressBarControlTypeId, "AXProgressIndicator"),
    (UIA_TableControlTypeId, "AXTable"),
    (UIA_DataGridControlTypeId, "AXTable"),
    (UIA_ToolBarControlTypeId, "AXToolbar"),
    (UIA_SplitButtonControlTypeId, "AXMenuButton"),
    (UIA_SpinnerControlTypeId, "AXIncrementor"),
    (UIA_ThumbControlTypeId, "AXValueIndicator"),
    (UIA_SeparatorControlTypeId, "AXSplitter"),
];
const SUBROLES: &[(UIA_CONTROLTYPE_ID, &str)] =
    &[(UIA_TabItemControlTypeId, "AXTabButton"), (UIA_ListItemControlTypeId, "AXListItem"), (UIA_TreeItemControlTypeId, "AXOutlineRow")];
const SELECTABLE: &[UIA_CONTROLTYPE_ID] = &[
    UIA_RadioButtonControlTypeId,
    UIA_TabItemControlTypeId,
    UIA_ListItemControlTypeId,
    UIA_TreeItemControlTypeId,
    UIA_DataItemControlTypeId,
];
const PICKED: &[UIA_CONTROLTYPE_ID] = &[UIA_RadioButtonControlTypeId, UIA_TabItemControlTypeId];
const OFFSCREEN: Rect = Rect { x: -1e9, y: -1e9, w: 0.0, h: 0.0 };
const ES_MULTILINE: isize = 4;
const STYLES: &[UIA_TEXTATTRIBUTE_ID] = &[
    UIA_FontWeightAttributeId,
    UIA_IsItalicAttributeId,
    UIA_UnderlineStyleAttributeId,
    UIA_StrikethroughStyleAttributeId,
    UIA_BulletStyleAttributeId,
];

#[derive(Clone)]
pub(super) struct Uia {
    pub(super) auto: IUIAutomation,
    pub(super) view: IUIAutomationCondition,
    pub(super) request: IUIAutomationCacheRequest,
    pub(super) walker: IUIAutomationTreeWalker,
}

thread_local! {
    static UIA: OnceCell<Result<Uia, String>> = const { OnceCell::new() };
    static GENERATION: Cell<u64> = const { Cell::new(0) };
}

fn create() -> windows::core::Result<Uia> {
    unsafe {
        let auto: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        let request = auto.CreateCacheRequest()?;
        for property in PROPERTIES {
            request.AddProperty(*property)?;
        }
        Ok(Uia { view: auto.ControlViewCondition()?, walker: auto.ControlViewWalker()?, request, auto })
    }
}

pub(super) fn uia() -> Result<Uia, Failure> {
    UIA.with(|cell| cell.get_or_init(|| create().map_err(|e| e.message())).clone())
        .map_err(|m| fail(ErrorCode::ActionFailed, format!("UI Automation is unavailable: {m}")))
}

fn generation() -> u64 {
    GENERATION.with(Cell::get)
}

pub(super) fn refresh() {
    GENERATION.with(|g| g.set(g.get() + 1));
}

pub(super) struct Var(VARIANT);

impl Drop for Var {
    fn drop(&mut self) {
        let _ = unsafe { VariantClear(&mut self.0) };
    }
}

impl Var {
    fn vt(&self) -> u16 {
        unsafe { self.0.Anonymous.Anonymous.vt.0 }
    }

    pub(super) fn string(&self) -> Option<String> {
        (self.vt() == VT_BSTR.0).then(|| unsafe { self.0.Anonymous.Anonymous.Anonymous.bstrVal.to_string() })
    }

    pub(super) fn flag(&self) -> Option<bool> {
        (self.vt() == VT_BOOL.0).then(|| unsafe { self.0.Anonymous.Anonymous.Anonymous.boolVal.0 != 0 })
    }

    pub(super) fn int(&self) -> Option<i32> {
        (self.vt() == VT_I4.0).then(|| unsafe { self.0.Anonymous.Anonymous.Anonymous.lVal })
    }

    pub(super) fn float(&self) -> Option<f64> {
        match self.vt() {
            v if v == VT_R8.0 => Some(unsafe { self.0.Anonymous.Anonymous.Anonymous.dblVal }),
            _ => self.int().map(f64::from),
        }
    }

    fn unknown(&self) -> Option<windows::core::IUnknown> {
        (self.vt() == VT_UNKNOWN.0).then(|| unsafe { (*self.0.Anonymous.Anonymous.Anonymous.punkVal).clone() }).flatten()
    }

    fn array<T: Default + Copy>(&self, element: u16) -> Vec<T> {
        if self.vt() != VT_ARRAY.0 | element {
            return vec![];
        }
        unsafe { elements(self.0.Anonymous.Anonymous.Anonymous.parray) }
    }
}

unsafe fn elements<T: Default + Copy>(array: *const SAFEARRAY) -> Vec<T> {
    if array.is_null() {
        return vec![];
    }
    let (Ok(low), Ok(high)) = (SafeArrayGetLBound(array, 1), SafeArrayGetUBound(array, 1)) else { return vec![] };
    (low..=high)
        .filter_map(|i| {
            let mut out = T::default();
            SafeArrayGetElement(array, &i, &mut out as *mut T as *mut _).ok().map(|_| out)
        })
        .collect()
}

pub(super) fn cached(ui: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<Var> {
    unsafe { ui.GetCachedPropertyValue(id) }.ok().map(Var)
}

pub(super) fn current(ui: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<Var> {
    unsafe { ui.GetCurrentPropertyValue(id) }.ok().map(Var)
}

fn runtime_id(ui: &IUIAutomationElement) -> Vec<i32> {
    let ids = cached(ui, UIA_RuntimeIdPropertyId).map(|v| v.array::<i32>(VT_I4.0)).unwrap_or_default();
    if !ids.is_empty() {
        return ids;
    }
    unsafe {
        match ui.GetRuntimeId() {
            Ok(array) => {
                let ids = elements(array);
                let _ = SafeArrayDestroy(array);
                ids
            }
            Err(_) => vec![],
        }
    }
}

#[derive(Clone)]
pub struct El {
    pub(super) ui: IUIAutomationElement,
    id: Rc<[i32]>,
    stamp: u64,
}

impl PartialEq for El {
    fn eq(&self, other: &El) -> bool {
        if self.id.is_empty() || other.id.is_empty() {
            self.ui == other.ui
        } else {
            self.id == other.id
        }
    }
}

impl El {
    pub(super) fn new(ui: IUIAutomationElement) -> El {
        El { id: runtime_id(&ui).into(), ui, stamp: generation() }
    }

    pub(super) fn window(hwnd: HWND) -> Result<El, Failure> {
        let uia = uia()?;
        unsafe { uia.auto.ElementFromHandleBuildCache(hwnd, &uia.request) }
            .map(El::new)
            .map_err(|e| fail(ErrorCode::NoWindow, format!("the window cannot be read with UI Automation: {}", e.message())))
    }

    pub(super) fn hash(&self) -> usize {
        self.id.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, n| (h ^ *n as u32 as u64).wrapping_mul(0x0100_0000_01b3)) as usize
    }

    fn fresh(&self) -> Option<IUIAutomationElement> {
        if self.stamp == generation() {
            return Some(self.ui.clone());
        }
        let uia = uia().ok()?;
        unsafe { self.ui.BuildUpdatedCache(&uia.request) }.ok()
    }

    pub(super) fn pid(&self) -> Option<i32> {
        unsafe { self.ui.CurrentProcessId() }.ok()
    }

    pub(super) fn property(&self, id: UIA_PROPERTY_ID) -> Option<Var> {
        current(&self.ui, id)
    }

    pub(super) fn pattern<T: Interface>(&self, id: UIA_PATTERN_ID) -> Option<T> {
        unsafe { self.ui.GetCurrentPatternAs::<T>(id) }.ok()
    }

    pub(super) fn focus(&self) -> Result<(), Failure> {
        unsafe { self.ui.SetFocus() }.map_err(|e| fail(ErrorCode::ActionFailed, format!("Focusing the element failed ({})", e.message())))
    }

    pub(super) fn focused(&self) -> bool {
        self.property(UIA_HasKeyboardFocusPropertyId).and_then(|v| v.flag()).unwrap_or(false)
    }

    fn text(&self) -> Option<String> {
        if let Some(value) = self.pattern::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            return unsafe { value.CurrentValue() }.ok().map(|v| v.to_string());
        }
        let text = self.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
        unsafe { text.DocumentRange().and_then(|r| r.GetText(-1)) }.ok().map(|v| v.to_string())
    }

    pub(super) fn selection(&self) -> Option<(usize, usize)> {
        let pattern = self.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
        let selected = unsafe { pattern.GetSelection().ok()?.GetElement(0).ok()? };
        let start = prefix(&pattern, &selected, TextPatternRangeEndpoint_Start)?.encode_utf16().count();
        let length = unsafe { selected.GetText(-1) }.ok()?.to_string().encode_utf16().count();
        Some((start, length))
    }

    fn writable(&self) -> Option<IUIAutomationValuePattern> {
        self.pattern::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .filter(|p| unsafe { p.CurrentIsReadOnly() }.is_ok_and(|r| !r.as_bool()))
    }

    pub(super) fn write(&self, value: &str, index: u32) -> Result<text::Held, Failure> {
        let failed =
            |e: windows::core::Error| fail(ErrorCode::ActionFailed, format!("setting element {index}'s value failed ({})", e.message()));
        if let Some(p) = self.writable() {
            unsafe { p.SetValue(&BSTR::from(value)) }.map_err(failed)?;
            return Ok(text::Held::Text(value.to_string()));
        }
        let p = self.pattern::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId).ok_or_else(|| {
            fail(
                ErrorCode::ActionFailed,
                format!("element {index}'s value cannot be set; click it and use typeText or paste, or use its controls"),
            )
        })?;
        let n = text::number(value)
            .ok_or_else(|| fail(ErrorCode::ActionFailed, format!("element {index} holds a number, and {value:?} is not one")))?;
        unsafe { p.SetValue(n) }.map_err(failed)?;
        Ok(text::Held::Number(n))
    }

    pub(super) fn scrolls(&self) -> bool {
        self.pattern::<IUIAutomationScrollPattern>(UIA_ScrollPatternId).is_some()
    }

    pub(super) fn scroll_pages(&self, direction: Direction, pages: f64) -> Result<bool, Failure> {
        let Some(p) = self.pattern::<IUIAutomationScrollPattern>(UIA_ScrollPatternId) else { return Ok(false) };
        if pages.is_nan() || pages <= 0.0 {
            return Ok(false);
        }
        let vertical = matches!(direction, Direction::Up | Direction::Down);
        let read = unsafe {
            if vertical {
                (p.CurrentVerticallyScrollable(), p.CurrentVerticalViewSize(), p.CurrentVerticalScrollPercent())
            } else {
                (p.CurrentHorizontallyScrollable(), p.CurrentHorizontalViewSize(), p.CurrentHorizontalScrollPercent())
            }
        };
        let (Ok(scrollable), Ok(view), Ok(now)) = read else { return Ok(false) };
        let target = crate::geometry::page_target(now, direction, pages, view / 100.0, 100.0);
        let Some(target) = target.filter(|_| scrollable.as_bool() && now >= 0.0) else { return Ok(false) };
        let (horizontal, vertical) = if vertical { (UIA_ScrollPatternNoScroll, target) } else { (target, UIA_ScrollPatternNoScroll) };
        unsafe { p.SetScrollPercent(horizontal, vertical) }
            .map(|_| true)
            .map_err(|e| fail(ErrorCode::ActionFailed, format!("setting the scroll position failed ({})", e.message())))
    }

    pub(super) fn select_range(&self, value: &str, range: [isize; 2]) -> Result<(), Failure> {
        let unsupported = || fail(ErrorCode::ActionFailed, "The element does not support setting its text selection");
        let pattern = self.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId).ok_or_else(unsupported)?;
        let units: Vec<u16> = value.encode_utf16().collect();
        let (start, end) = (range[0].max(0) as usize, (range[0] + range[1]).max(0) as usize);
        let (Some(before), Some(wanted)) = (units.get(..start), units.get(start..end)) else { return Err(unsupported()) };
        let (before, wanted) = (String::from_utf16_lossy(before), String::from_utf16_lossy(wanted));
        let scalars = [before.chars().count() as isize, wanted.chars().count() as isize];
        for candidate in [range, scalars] {
            let Some(span) = span(&pattern, candidate) else { continue };
            let placed = prefix(&pattern, &span, TextPatternRangeEndpoint_Start).is_some_and(|head| head == before);
            if placed && unsafe { span.GetText(-1) }.is_ok_and(|text| text == wanted) {
                return unsafe { span.Select() }
                    .map_err(|e| fail(ErrorCode::ActionFailed, format!("setting the selection failed ({})", e.message())));
            }
        }
        Err(fail(
            ErrorCode::ActionFailed,
            "The app's text positions do not line up with its text, so desk cannot select it exactly; select it with clicks or keys instead",
        ))
    }

    pub(super) fn perform(&self, action: &str) -> Result<(), Failure> {
        let failed = |e: windows::core::Error| fail(ErrorCode::ActionFailed, format!("{action} failed ({})", e.message()));
        let missing = || fail(ErrorCode::ActionFailed, format!("{action} is not available for this element; observe again"));
        unsafe {
            match action {
                "AXPress" => {
                    if let Some(p) = self.pattern::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                        return p.Invoke().map_err(failed);
                    }
                    if let Some(p) = self.pattern::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                        return p.Toggle().map_err(failed);
                    }
                    if let Some(p) = self.pattern::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                        return p.Select().map_err(failed);
                    }
                    if let Some(p) = self.pattern::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                        return if p.CurrentExpandCollapseState() == Ok(ExpandCollapseState_Expanded) { p.Collapse() } else { p.Expand() }
                            .map_err(failed);
                    }
                    let p = self.pattern::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId).ok_or_else(missing)?;
                    p.DoDefaultAction().map_err(failed)
                }
                "AXExpand" | "AXShowMenu" => self
                    .pattern::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
                    .ok_or_else(missing)?
                    .Expand()
                    .map_err(failed),
                "AXCollapse" => self
                    .pattern::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
                    .ok_or_else(missing)?
                    .Collapse()
                    .map_err(failed),
                "AXIncrement" | "AXDecrement" => {
                    let p = self.pattern::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId).ok_or_else(missing)?;
                    let step = p.CurrentSmallChange().ok().filter(|s| *s > 0.0).or_else(|| p.CurrentLargeChange().ok()).unwrap_or(1.0);
                    let (low, high) = (p.CurrentMinimum().unwrap_or(f64::MIN), p.CurrentMaximum().unwrap_or(f64::MAX));
                    let now = p.CurrentValue().map_err(failed)?;
                    let next = if action == "AXIncrement" { now + step } else { now - step };
                    p.SetValue(next.clamp(low, high)).map_err(failed)
                }
                "AXScrollToVisible" => self
                    .pattern::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
                    .ok_or_else(missing)?
                    .ScrollIntoView()
                    .map_err(failed),
                _ => Err(missing()),
            }
        }
    }
}

impl drive::Element for El {
    const SELECTS: &'static [&'static str] = &["AXRow"];

    fn role(&self) -> String {
        self.fresh().map(|ui| identity(&ui).0).unwrap_or_else(|| "AXUnknown".into())
    }

    fn parent(&self) -> Option<El> {
        let uia = uia().ok()?;
        unsafe { uia.walker.GetParentElementBuildCache(&self.ui, &uia.request) }.ok().map(El::new)
    }

    fn children(&self) -> Vec<El> {
        let Ok(uia) = uia() else { return vec![] };
        let Ok(found) = (unsafe { self.ui.FindAllBuildCache(TreeScope_Children, &uia.view, &uia.request) }) else { return vec![] };
        let count = unsafe { found.Length() }.unwrap_or(0);
        (0..count).filter_map(|i| unsafe { found.GetElement(i) }.ok()).map(El::new).collect()
    }

    fn actions(&self) -> Vec<String> {
        self.fresh().map(|ui| actions(&ui)).unwrap_or_default()
    }

    fn frame(&self) -> Option<Rect> {
        unsafe { self.ui.CurrentBoundingRectangle() }.ok().and_then(|r| {
            let rect = Rect { x: r.left as f64, y: r.top as f64, w: (r.right - r.left) as f64, h: (r.bottom - r.top) as f64 };
            (rect.w > 0.0 || rect.h > 0.0).then_some(rect)
        })
    }

    fn label(&self) -> Option<String> {
        self.property(UIA_NamePropertyId).and_then(|v| v.string()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }

    fn dead(&self) -> bool {
        unsafe { self.ui.CurrentProcessId() }.is_err()
    }

    fn secure(&self) -> bool {
        self.property(UIA_IsPasswordPropertyId).and_then(|v| v.flag()).unwrap_or(false)
    }

    fn settable(&self) -> bool {
        self.fresh().is_some_and(|ui| settable(&ui))
    }

    fn selectable(&self) -> bool {
        self.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId).is_some()
    }

    fn contents(&self) -> Option<String> {
        (!self.secure()).then(|| self.text()).flatten()
    }

    fn held(&self) -> Option<text::Held> {
        if self.secure() {
            return None;
        }
        if let Some(state) = self.property(UIA_ToggleToggleStatePropertyId).and_then(|v| v.int()) {
            return Some(if state == ToggleState_Indeterminate.0 {
                text::Held::Number(f64::from(state))
            } else {
                text::Held::Flag(state == ToggleState_On.0)
            });
        }
        if let Some(value) = self.writable() {
            return unsafe { value.CurrentValue() }.ok().map(|v| text::Held::Text(v.to_string()));
        }
        if let Some(range) = self.pattern::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId) {
            return unsafe { range.CurrentValue() }.ok().map(text::Held::Number);
        }
        self.text().map(text::Held::Text)
    }

    fn selected_text(&self) -> Option<String> {
        if self.secure() {
            return None;
        }
        let pattern = self.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
        let ranges = unsafe { pattern.GetSelection() }.ok()?;
        let first = unsafe { ranges.GetElement(0) }.ok()?;
        let text = unsafe { first.GetText(-1) }.ok()?.to_string();
        (!text.is_empty()).then_some(text)
    }

    fn current(self) -> El {
        match self.fresh() {
            Some(ui) => El { ui, id: self.id, stamp: generation() },
            None => self,
        }
    }
}

pub(super) fn focused() -> Option<El> {
    let uia = uia().ok()?;
    unsafe { uia.auto.GetFocusedElementBuildCache(&uia.request) }.ok().map(El::new)
}

pub(super) fn at(p: Point) -> Option<El> {
    let uia = uia().ok()?;
    let point = POINT { x: p.x.round() as i32, y: p.y.round() as i32 };
    unsafe { uia.auto.ElementFromPointBuildCache(point, &uia.request) }.ok().map(El::new)
}

fn string(ui: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<String> {
    cached(ui, id).and_then(|v| v.string()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn flag(ui: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<bool> {
    cached(ui, id).and_then(|v| v.flag())
}

fn int(ui: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<i32> {
    cached(ui, id).and_then(|v| v.int())
}

fn identity(ui: &IUIAutomationElement) -> (String, Option<String>) {
    let control = control(ui);
    let framework = string(ui, UIA_FrameworkIdPropertyId).unwrap_or_default();
    let hwnd = int(ui, UIA_NativeWindowHandlePropertyId).unwrap_or(0);
    let multiline = hwnd != 0 && unsafe { GetWindowLongPtrW(HWND(hwnd as isize as *mut _), GWL_STYLE) } & ES_MULTILINE != 0;
    let heading = int(ui, UIA_HeadingLevelPropertyId).filter(|level| (HeadingLevel1.0..=HeadingLevel9.0).contains(level));
    let editable = flag(ui, UIA_IsValuePatternAvailablePropertyId) == Some(true) && flag(ui, UIA_ValueIsReadOnlyPropertyId) != Some(true);
    if flag(ui, UIA_IsPasswordPropertyId) == Some(true) {
        return ("AXTextField".into(), Some("AXSecureTextField".into()));
    }
    if hwnd != 0 && HWND(hwnd as isize as *mut _) == unsafe { GetDesktopWindow() } {
        return ("AXApplication".into(), None);
    }
    if heading.is_some() {
        return ("AXHeading".into(), None);
    }
    let role = if control == UIA_EditControlTypeId {
        if multiline {
            "AXTextArea"
        } else {
            "AXTextField"
        }
    } else if control == UIA_DocumentControlTypeId {
        if matches!(framework.as_str(), "Chrome" | "Gecko") {
            "AXWebArea"
        } else {
            "AXTextArea"
        }
    } else if control == UIA_ComboBoxControlTypeId {
        if editable {
            "AXComboBox"
        } else {
            "AXPopUpButton"
        }
    } else if control == UIA_PaneControlTypeId && flag(ui, UIA_IsScrollPatternAvailablePropertyId) == Some(true) {
        "AXScrollArea"
    } else {
        ROLES.iter().find(|(id, _)| *id == control).map_or("AXGroup", |(_, role)| role)
    };
    let subrole = SUBROLES.iter().find(|(id, _)| *id == control).map(|(_, subrole)| subrole.to_string());
    (role.into(), subrole)
}

fn control(ui: &IUIAutomationElement) -> UIA_CONTROLTYPE_ID {
    UIA_CONTROLTYPE_ID(int(ui, UIA_ControlTypePropertyId).unwrap_or(0))
}

fn expansion(ui: &IUIAutomationElement) -> Option<bool> {
    let state = ExpandCollapseState(int(ui, UIA_ExpandCollapseExpandCollapseStatePropertyId)?);
    if state == ExpandCollapseState_LeafNode {
        None
    } else {
        Some(state != ExpandCollapseState_Collapsed)
    }
}

fn actions(ui: &IUIAutomationElement) -> Vec<String> {
    let has = |id| flag(ui, id) == Some(true);
    let mut out = vec![];
    let selects = has(UIA_IsSelectionItemPatternAvailablePropertyId) && SELECTABLE.contains(&control(ui));
    let default =
        string(ui, UIA_LegacyIAccessibleDefaultActionPropertyId).is_some() && has(UIA_IsLegacyIAccessiblePatternAvailablePropertyId);
    if has(UIA_IsInvokePatternAvailablePropertyId) || has(UIA_IsTogglePatternAvailablePropertyId) || selects || default {
        out.push("AXPress".to_string());
    }
    if has(UIA_IsExpandCollapsePatternAvailablePropertyId) {
        match expansion(ui) {
            Some(true) => out.push("AXCollapse".into()),
            Some(false) => out.push("AXExpand".into()),
            None => {}
        }
    }
    if has(UIA_IsRangeValuePatternAvailablePropertyId) && flag(ui, UIA_RangeValueIsReadOnlyPropertyId) != Some(true) {
        out.extend(["AXIncrement".to_string(), "AXDecrement".to_string()]);
    }
    out
}

fn settable(ui: &IUIAutomationElement) -> bool {
    let value = flag(ui, UIA_IsValuePatternAvailablePropertyId) == Some(true) && flag(ui, UIA_ValueIsReadOnlyPropertyId) != Some(true);
    let range =
        flag(ui, UIA_IsRangeValuePatternAvailablePropertyId) == Some(true) && flag(ui, UIA_RangeValueIsReadOnlyPropertyId) != Some(true);
    value || range
}

fn frame(ui: &IUIAutomationElement) -> Option<Rect> {
    let r = cached(ui, UIA_BoundingRectanglePropertyId).map(|v| v.array::<f64>(VT_R8.0)).unwrap_or_default();
    let rect = match r.as_slice() {
        [x, y, w, h] => Some(Rect { x: *x, y: *y, w: *w, h: *h }),
        _ => None,
    };
    match rect.filter(|r| r.w > 0.0 || r.h > 0.0) {
        Some(rect) => Some(rect),
        None if flag(ui, UIA_IsOffscreenPropertyId) == Some(true) => Some(OFFSCREEN),
        None => None,
    }
}

pub(super) fn fetch(e: &El) -> Node {
    let Some(ui) = e.fresh() else {
        return Node {
            props: Props { role: "AXUnknown".into(), ..Default::default() },
            has_value: false,
            raw: None,
            rendered: None,
            frame: None,
            children: vec![],
        };
    };
    let (role, subrole) = identity(&ui);
    let secure = tree::secure(&role, subrole.as_deref());
    let name = string(&ui, UIA_NamePropertyId);
    let raw_name = cached(&ui, UIA_NamePropertyId).and_then(|v| v.string());
    let control = control(&ui);
    let mut children = e.children();
    let text = role == "AXStaticText";
    let folds = matches!(role.as_str(), "AXLink" | "AXHeading" | "AXRow") && name.is_some();
    if folds && !children.is_empty() && children.iter().all(|c| int(&c.ui, UIA_ControlTypePropertyId) == Some(UIA_TextControlTypeId.0)) {
        children.clear();
    }
    let toggle = int(&ui, UIA_ToggleToggleStatePropertyId).filter(|_| control != UIA_ButtonControlTypeId);
    let picked = flag(&ui, UIA_SelectionItemIsSelectedPropertyId);
    let value = if text {
        name.clone()
    } else if let Some(state) = toggle {
        Some(state.to_string())
    } else if PICKED.contains(&control) {
        picked.map(|on| u8::from(on).to_string())
    } else if role == "AXHeading" {
        int(&ui, UIA_HeadingLevelPropertyId).map(|level| (level - HeadingLevel1.0 + 1).to_string())
    } else {
        cached(&ui, UIA_RangeValueValuePropertyId).and_then(|v| v.float()).map(|n| n.to_string())
    };
    let props = Props {
        title: if text { None } else { name },
        description: string(&ui, UIA_HelpTextPropertyId).or_else(|| string(&ui, UIA_FullDescriptionPropertyId)),
        value: value.clone(),
        identifier: string(&ui, UIA_AutomationIdPropertyId),
        expanded: expansion(&ui),
        focused: flag(&ui, UIA_HasKeyboardFocusPropertyId) == Some(true),
        disabled: flag(&ui, UIA_IsEnabledPropertyId) == Some(false),
        selected: picked == Some(true) && !PICKED.contains(&control),
        secure,
        role,
        subrole,
        ..Default::default()
    };
    let has_value = value.is_some();
    let raw = if text { raw_name } else { value };
    Node { props, has_value, raw, rendered: None, frame: frame(&ui), children }
}

fn span(pattern: &IUIAutomationTextPattern, range: [isize; 2]) -> Option<IUIAutomationTextRange> {
    unsafe {
        let span = pattern.DocumentRange().ok()?;
        span.MoveEndpointByRange(TextPatternRangeEndpoint_End, &span, TextPatternRangeEndpoint_Start).ok()?;
        if range[0] > 0 {
            span.Move(TextUnit_Character, i32::try_from(range[0]).ok()?).ok()?;
        }
        if range[1] > 0 {
            span.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, i32::try_from(range[1]).ok()?).ok()?;
        }
        Some(span)
    }
}

fn prefix(pattern: &IUIAutomationTextPattern, at: &IUIAutomationTextRange, endpoint: TextPatternRangeEndpoint) -> Option<String> {
    unsafe {
        let head = pattern.DocumentRange().ok()?;
        head.MoveEndpointByRange(TextPatternRangeEndpoint_End, at, endpoint).ok()?;
        head.GetText(-1).ok().map(|text| text.to_string())
    }
}

fn characters(range: &IUIAutomationTextRange) -> Option<usize> {
    unsafe {
        let head = range.Clone().ok()?;
        usize::try_from(-head.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, -i32::MAX).ok()?).ok()
    }
}

fn visible(pattern: &IUIAutomationTextPattern) -> Option<[isize; 2]> {
    unsafe {
        let ranges = pattern.GetVisibleRanges().ok()?;
        let count = ranges.Length().ok()?;
        if count < 1 {
            return None;
        }
        let shown = ranges.GetElement(0).ok()?;
        let start = prefix(pattern, &shown, TextPatternRangeEndpoint_Start)?.encode_utf16().count();
        shown.MoveEndpointByRange(TextPatternRangeEndpoint_End, &ranges.GetElement(count - 1).ok()?, TextPatternRangeEndpoint_End).ok()?;
        let length = shown.GetText(-1).ok()?.to_string().encode_utf16().count();
        Some([isize::try_from(start).ok()?, isize::try_from(length).ok()?])
    }
}

fn mixed(range: &IUIAutomationTextRange) -> bool {
    let Ok(sentinel) = (unsafe { UiaGetReservedMixedAttributeValue() }) else { return true };
    STYLES.iter().any(|id| unsafe { range.GetAttributeValue(*id) }.ok().map(Var).and_then(|v| v.unknown()).as_ref() == Some(&sentinel))
}

fn style(range: &IUIAutomationTextRange) -> text::TextStyle {
    let read = |id| unsafe { range.GetAttributeValue(id) }.ok().map(Var);
    let marked = |id| read(id).and_then(|v| v.int()).is_some_and(|style| style != 0);
    text::TextStyle {
        bold: read(UIA_FontWeightAttributeId).and_then(|v| v.int()).is_some_and(|weight| weight >= 600),
        italic: read(UIA_IsItalicAttributeId).and_then(|v| v.flag()).unwrap_or(false),
        underline: marked(UIA_UnderlineStyleAttributeId),
        strike: marked(UIA_StrikethroughStyleAttributeId),
        list_prefix: marked(UIA_BulletStyleAttributeId).then(|| "•".to_string()),
        ..Default::default()
    }
}

fn runs(pattern: &IUIAutomationTextPattern, range: [isize; 2], expected: &str) -> Option<Vec<(String, text::TextStyle)>> {
    let whole = span(pattern, range)?;
    if !mixed(&whole) {
        let text = unsafe { whole.GetText(-1) }.ok()?.to_string();
        return (text == expected).then(|| vec![(text, style(&whole))]);
    }
    let total = expected.encode_utf16().count();
    let mut written = 0;
    let mut out = vec![];
    unsafe {
        let cursor = whole.Clone().ok()?;
        cursor.MoveEndpointByRange(TextPatternRangeEndpoint_End, &cursor, TextPatternRangeEndpoint_Start).ok()?;
        while written < total {
            let at = cursor.Clone().ok()?;
            cursor.ExpandToEnclosingUnit(TextUnit_Format).ok()?;
            if cursor.CompareEndpoints(TextPatternRangeEndpoint_Start, &at, TextPatternRangeEndpoint_Start).ok()? < 0 {
                cursor.MoveEndpointByRange(TextPatternRangeEndpoint_Start, &at, TextPatternRangeEndpoint_Start).ok()?;
            }
            if cursor.CompareEndpoints(TextPatternRangeEndpoint_End, &whole, TextPatternRangeEndpoint_End).ok()? > 0 {
                cursor.MoveEndpointByRange(TextPatternRangeEndpoint_End, &whole, TextPatternRangeEndpoint_End).ok()?;
            }
            let text = cursor.GetText(-1).ok()?.to_string();
            let length = text.encode_utf16().count();
            if length == 0 {
                return None;
            }
            written += length;
            out.push((text, style(&cursor)));
            cursor.MoveEndpointByRange(TextPatternRangeEndpoint_Start, &cursor, TextPatternRangeEndpoint_End).ok()?;
        }
    }
    (out.iter().map(|(text, _)| text.as_str()).collect::<String>() == expected).then_some(out)
}

pub(super) fn complete(e: &El, mut n: Node) -> Node {
    let Some(ui) = e.fresh() else { return n };
    n.props.actions = actions(&ui);
    n.props.settable = settable(&ui);
    let role = n.props.role.clone();
    let field = matches!(role.as_str(), "AXTextArea" | "AXTextField");
    let patterned = flag(&ui, UIA_IsTextPatternAvailablePropertyId) == Some(true);
    let valued = flag(&ui, UIA_IsValuePatternAvailablePropertyId) == Some(true);
    let wants = !n.props.secure && role != "AXWebArea" && role != "AXStaticText" && (valued || (patterned && field));
    let rich = !n.props.secure && patterned && (field || (role == "AXStaticText" && n.children.is_empty()));
    let pattern = e.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId).filter(|_| rich || (wants && !valued));
    let shown = pattern.as_ref().filter(|_| rich && field).and_then(visible);
    let mut more = false;
    let read = if !wants {
        None
    } else if valued {
        cached(&ui, UIA_ValueValuePropertyId).and_then(|v| v.string())
    } else {
        pattern.as_ref().and_then(|pattern| {
            let limit = shown.map_or(0, |[start, length]| (start + length) as usize) + tree::MAX_TEXT;
            let count = i32::try_from(limit + 1).ok()?;
            let text = unsafe { pattern.DocumentRange().and_then(|r| r.GetText(count)) }.ok()?.to_string();
            more = text.encode_utf16().count() > limit;
            Some(text)
        })
    };
    if let Some(value) = read {
        if role == "AXLink" {
            n.props.url = Some(value.trim().to_string()).filter(|v| !v.is_empty());
        } else {
            n.props.value = Some(value.trim().to_string()).filter(|v| !v.is_empty());
            n.has_value = true;
            n.raw = Some(value);
        }
    }
    if let Some(pattern) = pattern.filter(|_| rich) {
        if field {
            n.props.visible_text =
                n.raw.as_deref().and_then(|raw| text::visible_text(raw, shown?, tree::MAX_TEXT)).map(|v| text::VisibleText { more, ..v });
        }
        if more {
            n.raw = None;
        }
        n.rendered = n.raw.as_deref().and_then(|raw| {
            text::render_visible(raw, n.props.visible_text.as_ref(), tree::MAX_TEXT, |range, expected| runs(&pattern, range, expected))
        });
        n.props.rich_text = n.rendered.as_ref().map(|rendered| rendered.markdown.clone());
    }
    n
}

pub struct Source;

impl walk::Source for Source {
    type El = El;

    fn fetch(&mut self, e: &El) -> Node {
        fetch(e)
    }

    fn complete(&mut self, e: &El, n: Node) -> Node {
        complete(e, n)
    }

    fn hash(&self, e: &El) -> usize {
        e.hash()
    }

    fn marker(&mut self, e: &El) -> Option<walk::Marker<El>> {
        if cancellation::cancelled() || e.secure() {
            return None;
        }
        let pattern = e.pattern::<IUIAutomationTextPattern>(UIA_TextPatternId)?;
        let document = unsafe { pattern.DocumentRange() }.ok()?;
        let raw = unsafe { document.GetText(tree::MAX_TEXT as i32 + 1) }.ok()?.to_string();
        let length = raw.encode_utf16().count();
        if length == 0 {
            return None;
        }
        if length > tree::MAX_TEXT {
            return Some(walk::Marker::Omitted(characters(&document).unwrap_or(length)));
        }
        let rendered = text::render_visible(&raw, None, tree::MAX_TEXT, |range, expected| runs(&pattern, range, expected));
        Some(walk::Marker::Text { range: e.clone(), raw, rendered })
    }
}

pub(super) fn web_ready(w: &El, required: bool) -> Option<bool> {
    walk::web_ready(w.clone(), required, |element| {
        if cancellation::cancelled() {
            return None;
        }
        let ui = element.fresh()?;
        Some((identity(&ui).0 == "AXWebArea", element.children()))
    })
}

pub(super) fn busy(w: &El) -> bool {
    walk::busy(w, 0, &mut 0, &mut |e: &El| {
        let ui = e.fresh();
        let offscreen = ui.as_ref().and_then(|ui| flag(ui, UIA_IsOffscreenPropertyId)) == Some(true);
        let role = ui.filter(|_| !offscreen).map(|ui| identity(&ui).0);
        (role, if offscreen { vec![] } else { e.children() })
    })
}
