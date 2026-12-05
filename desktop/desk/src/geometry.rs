use crate::protocol::{Amount, Direction, ErrorCode, Failure, Point, Rect};
use std::time::Duration;

pub const MAX_EDGE: f64 = 32_768.0;
pub const MAX_PIXELS: f64 = 64_000_000.0;
const PRESS_MS: u64 = 50;

pub fn press_ms(hold: u32) -> u64 {
    if hold == 0 {
        PRESS_MS
    } else {
        hold.min(10_000) as u64
    }
}

pub fn union(a: Rect, b: Rect) -> Rect {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
}

pub fn drag(a: Point, b: Point, mut moved: impl FnMut(Point) -> Result<(), Failure>) -> (Point, Result<(), Failure>) {
    let mut last = a;
    let dragged = (|| {
        crate::cancellation::wait(Duration::from_millis(PRESS_MS));
        for s in 1..=12 {
            let t = s as f64 / 12.0;
            let point = Point { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
            moved(point)?;
            last = point;
            crate::cancellation::wait(Duration::from_millis(12));
        }
        Ok(())
    })();
    (last, dragged)
}

pub fn page_target(now: f64, direction: Direction, pages: f64, shown: f64, full: f64) -> Option<f64> {
    if !(shown > 0.0 && shown < 1.0) {
        return None;
    }
    let sign = if matches!(direction, Direction::Up | Direction::Left) { -1.0 } else { 1.0 };
    Some((now + sign * pages.min(20.0) * 0.85 * shown / (1.0 - shown) * full).clamp(0.0, full))
}

pub fn clickable_point<T>(
    visible: Rect,
    index: u32,
    mut hit: impl FnMut(Point) -> Option<T>,
    mut is_target: impl FnMut(&T) -> bool,
    describe: impl FnOnce(&T) -> String,
) -> Result<Point, Failure> {
    let mut obstruction = None;
    for (fx, fy) in [(0.5, 0.5), (0.25, 0.5), (0.75, 0.5), (0.5, 0.25), (0.5, 0.75)] {
        let p = Point { x: visible.x + visible.w * fx, y: visible.y + visible.h * fy };
        if let Some(element) = hit(p) {
            if is_target(&element) {
                return Ok(p);
            }
            obstruction.get_or_insert(element);
        }
    }
    let detail = obstruction.map(|element| format!("; hit testing found {} instead", describe(&element))).unwrap_or_default();
    Err(Failure::new(
        ErrorCode::ActionFailed,
        format!("Cannot verify a clickable point for element {index}{detail}; reveal it and observe again"),
    ))
}

pub fn scroll_pixels(amount: Amount, direction: Direction, viewport: Option<Rect>, fallback: Rect) -> i32 {
    let view = viewport.unwrap_or(fallback);
    match amount {
        Amount::Pixels(n) => n as i32,
        Amount::Pages(n) => {
            let extent = if matches!(direction, Direction::Up | Direction::Down) { view.h } else { view.w };
            (n.clamp(0.0, 20.0) * 0.85 * extent) as i32
        }
    }
}

pub fn size(r: Rect) -> Result<(usize, usize), String> {
    let (w, h) = (r.w.round(), r.h.round());
    if ![r.x, r.y, r.w, r.h].iter().all(|v| v.is_finite()) || w < 1.0 || h < 1.0 {
        return Err(format!("The window frame {}x{} has no drawable area.", r.w, r.h));
    }
    if w > MAX_EDGE || h > MAX_EDGE || w * h > MAX_PIXELS {
        return Err(format!(
            "The window frame {w}x{h} is too large to capture (limit {MAX_EDGE} pixels per side and {MAX_PIXELS} pixels)."
        ));
    }
    Ok((w as usize, h as usize))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_click_requires_a_positive_target_hit() {
        let rect = Rect { x: 10.0, y: 20.0, w: 100.0, h: 80.0 };
        for hits in [vec![None; 5], vec![Some("ancestor"); 5], vec![None, Some("cover"), Some("ancestor"), None, Some("cover")]] {
            let mut hits = hits.into_iter();
            assert!(clickable_point(
                rect,
                1,
                |_| hits.next().flatten(),
                |hit| *hit == "target" || *hit == "descendant",
                |hit| hit.to_string()
            )
            .is_err());
        }
        let mut hits = [Some("cover"), None, Some("descendant")].into_iter();
        let descendant =
            clickable_point(rect, 1, |_| hits.next().flatten(), |hit| *hit == "target" || *hit == "descendant", |hit| hit.to_string())
                .unwrap();
        assert_eq!((descendant.x, descendant.y), (85.0, 60.0));
        let target = clickable_point(rect, 1, |_| Some("target"), |hit| *hit == "target", |hit| hit.to_string()).unwrap();
        assert_eq!((target.x, target.y), (60.0, 60.0));
    }

    #[test]
    fn page_wheel_fallback_uses_the_scroll_pane_viewport() {
        let pane = Rect { x: 0.0, y: 0.0, w: 200.0, h: 400.0 };
        let row = Rect { x: 0.0, y: 0.0, w: 150.0, h: 20.0 };
        let window = Rect { x: 0.0, y: 0.0, w: 800.0, h: 1000.0 };
        assert_eq!(scroll_pixels(Amount::Pages(1.0), Direction::Down, Some(pane), row), 340);
        assert_eq!(scroll_pixels(Amount::Pages(0.5), Direction::Right, Some(pane), window), 85);
        assert_eq!(scroll_pixels(Amount::Pages(0.5), Direction::Up, None, window), 425);
        assert_eq!(scroll_pixels(Amount::Pixels(17), Direction::Down, Some(pane), row), 17);
    }
}
