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

fn grab(width: i32, height: i32, draw: impl FnOnce(HDC) -> bool) -> Result<Vec<u8>, String> {
    if width <= 0 || height <= 0 {
        return Err(format!("its frame {width}x{height} has no drawable area"));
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
                let pixels = if drawn {
                    Ok(std::slice::from_raw_parts(bits as *const u8, width as usize * height as usize * 4).to_vec())
                } else {
                    Err("PrintWindow failed".to_string())
                };
                SelectObject(memory, old);
                let _ = DeleteObject(bitmap.into());
                pixels
            }
            Err(e) => Err(format!("no bitmap could be created: {}", e.message())),
        };
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        out
    }
}

fn print(canvas: &mut Canvas, hwnd: HWND, frame: Rect) -> Result<(), String> {
    let mut outer = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut outer) }.map_err(|e| e.message())?;
    let (ow, oh) = (outer.right - outer.left, outer.bottom - outer.top);
    let pixels = grab(ow, oh, |dc| unsafe { PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() })
        .map_err(|e| format!("Windows could not draw \"{}\" on its own ({e})", tree::clip(&apps::title(hwnd), 80)))?;
    let source = Rect { x: frame.x - outer.left as f64, y: frame.y - outer.top as f64, w: frame.w, h: frame.h };
    canvas.paste(&pixels, ow as usize, source, frame);
    Ok(())
}

pub(super) fn window(hwnd: HWND, frame: Rect, popups: &[HWND]) -> Result<Screenshot, Failure> {
    let failed = |m: &str| fail(ErrorCode::ActionFailed, format!("screenshot failed: {m}"));
    let panels: Vec<(HWND, Rect)> = popups.iter().filter_map(|p| apps::frame(*p).map(|f| (*p, f))).collect();
    let area = panels.iter().fold(frame, |a, (_, p)| crate::geometry::union(a, *p));
    let (width, height) = crate::geometry::size(area).map_err(|m| failed(&m))?;
    let mut canvas = Canvas { area, width, height, pixels: vec![0; width * height * 4] };
    for (window, at) in std::iter::once((hwnd, frame)).chain(panels) {
        print(&mut canvas, window, at).map_err(|m| failed(&m))?;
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
