use super::*;
use base64::Engine;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, PW_RENDERFULLCONTENT};

struct Canvas {
    area: Rect,
    width: usize,
    height: usize,
    pixels: Vec<u8>,
}

impl Canvas {
    fn paste(&mut self, bgra: &[u8], width: usize, source: Rect, at: Rect) {
        let (ox, oy) = ((at.x - self.area.x) as i64, (at.y - self.area.y) as i64);
        let (sx, sy) = (source.x as i64, source.y as i64);
        for row in 0..at.h as i64 {
            let (ty, fy) = (oy + row, sy + row);
            if ty < 0 || ty >= self.height as i64 || fy < 0 {
                continue;
            }
            for col in 0..at.w as i64 {
                let (tx, fx) = (ox + col, sx + col);
                if tx < 0 || tx >= self.width as i64 || fx < 0 || fx >= width as i64 {
                    continue;
                }
                let from = (fy as usize * width + fx as usize) * 4;
                let to = (ty as usize * self.width + tx as usize) * 4;
                if from + 4 <= bgra.len() {
                    self.pixels[to] = bgra[from + 2];
                    self.pixels[to + 1] = bgra[from + 1];
                    self.pixels[to + 2] = bgra[from];
                    self.pixels[to + 3] = 255;
                }
            }
        }
    }
}

fn grab(width: i32, height: i32, draw: impl FnOnce(HDC) -> bool) -> Option<Vec<u8>> {
    if width <= 0 || height <= 0 {
        return None;
    }
    unsafe {
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(Some(screen));
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let out = match CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(bitmap) => {
                let old = SelectObject(memory, bitmap.into());
                let drawn = draw(memory);
                let pixels = drawn.then(|| std::slice::from_raw_parts(bits as *const u8, width as usize * height as usize * 4).to_vec());
                SelectObject(memory, old);
                let _ = DeleteObject(bitmap.into());
                pixels
            }
            Err(_) => None,
        };
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        out
    }
}

fn screen(r: Rect) -> Option<Vec<u8>> {
    grab(r.w as i32, r.h as i32, |dc| unsafe {
        let source = GetDC(None);
        let copied = BitBlt(dc, 0, 0, r.w as i32, r.h as i32, Some(source), r.x as i32, r.y as i32, SRCCOPY | CAPTUREBLT).is_ok();
        ReleaseDC(None, source);
        copied
    })
}

fn union(a: Rect, b: Rect) -> Rect {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
}

pub(super) fn window(hwnd: HWND, frame: Rect, popups: &[Rect]) -> Result<Screenshot, Failure> {
    let failed = |m: &str| fail(ErrorCode::ActionFailed, format!("screenshot failed: {m}"));
    let area = popups.iter().fold(frame, |a, p| union(a, *p));
    let (width, height) = (area.w.max(0.0) as usize, area.h.max(0.0) as usize);
    if width == 0 || height == 0 || width * height > 100_000_000 {
        return Err(failed("the window has no drawable area"));
    }
    let mut canvas = Canvas { area, width, height, pixels: vec![0; width * height * 4] };
    let mut outer = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut outer) }.map_err(|e| failed(&e.message()))?;
    let (ow, oh) = (outer.right - outer.left, outer.bottom - outer.top);
    let printed = grab(ow, oh, |dc| unsafe { PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() });
    let source = Rect { x: frame.x - outer.left as f64, y: frame.y - outer.top as f64, w: frame.w, h: frame.h };
    match printed {
        Some(pixels) => canvas.paste(&pixels, ow as usize, source, frame),
        None => {
            let pixels = screen(frame).ok_or_else(|| failed("the window could not be drawn"))?;
            canvas.paste(&pixels, frame.w as usize, Rect { x: 0.0, y: 0.0, ..frame }, frame);
        }
    }
    for popup in popups {
        if let Some(pixels) = screen(*popup) {
            canvas.paste(&pixels, popup.w as usize, Rect { x: 0.0, y: 0.0, ..*popup }, *popup);
        }
    }
    let mut png = vec![];
    {
        let mut encoder = png::Encoder::new(&mut png, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| failed(&e.to_string()))?;
        writer.write_image_data(&canvas.pixels).map_err(|e| failed(&e.to_string()))?;
    }
    Ok(Screenshot {
        png_base64: base64::engine::general_purpose::STANDARD.encode(&png),
        width: width as u32,
        height: height as u32,
        pixels_per_point: 1.0,
        frame: area,
    })
}
