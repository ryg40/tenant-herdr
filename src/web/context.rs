//! The drawing surface of one page: Servo's `SoftwareRenderingContext`,
//! whose frames start when the host says ([`super::driver`]).
//!
//! The context the spike proved. Its limits:
//! - It draws with Mesa's software rasterizer (llvmpipe) on the CPU: no GPU.
//! - Surfman connects it to the Wayland or X11 server it finds, else it runs
//!   on Mesa's surfaceless platform, with no display server at all. It never
//!   makes a window.
//! - Each frame is read back with `glReadPixels`, a copy from the surface to
//!   memory, and handed over as BGRA in a second pass.
//! - Like every Servo type it stays on the thread that made it: the engine's.
//! - No WebGL and no WebGPU: the `servo` feature builds neither.
//! - Surfman selects the software rasterizer through the process's
//!   environment: making a context sets `LIBGL_ALWAYS_SOFTWARE=1`
//!   (`mesa_surfaceless/device.rs` in surfman 0.14.0, also used by its
//!   Wayland and X11 backends), for the whole process and every program it
//!   starts later. Restoring it from the engine's thread would race the
//!   other threads' reads of the environment, so it is not restored; a
//!   program the app starts after a page exists inherits it unless the
//!   spawn removes it.
use super::{Error, driver::Driver, engine::Charge};
use servo::{RefreshDriver, RenderingContext, SoftwareRenderingContext};
use std::{rc::Rc, sync::Arc};

/// Fields drop in this order: the surface first, then the page's budget
/// charge, so the budget gets the pixels back only once they are freed.
pub(super) struct Context {
    inner: SoftwareRenderingContext,
    driver: Rc<Driver>,
    charge: Charge,
}

fn pixels(size: dpi::PhysicalSize<u32>) -> u64 {
    u64::from(size.width) * u64::from(size.height)
}

impl Context {
    /// A surface of `size`, which `charge` paid for. When no surface can be
    /// made, the charge comes back with the error, for the engine to drop
    /// once it recorded the error: the UI reads the error when it drops.
    pub(super) fn new(
        size: dpi::PhysicalSize<u32>,
        driver: Rc<Driver>,
        charge: Charge,
    ) -> Result<Self, (Error, Charge)> {
        let inner = match SoftwareRenderingContext::new(size) {
            Ok(inner) => inner,
            Err(error) => return Err((Error::Surface(Arc::new(error)), charge)),
        };
        let context = Self {
            inner,
            driver,
            charge,
        };
        // A surface just made has its size: the one confirmation the
        // backend gives. The UI may have asked for another size since it
        // paid.
        context.charge.confirmed(pixels(context.inner.size()));
        Ok(context)
    }
}

impl RefreshDriver for Driver {
    fn observe_next_frame(&self, start_frame_callback: Box<dyn Fn() + Send + 'static>) {
        self.observe(start_frame_callback);
    }
}

/// Servo's software context, but with the host's refresh driver.
impl RenderingContext for Context {
    fn prepare_for_rendering(&self) {
        self.inner.prepare_for_rendering();
    }

    fn read_to_image(&self, source_rectangle: servo::DeviceIntRect) -> Option<servo::RgbaImage> {
        self.inner.read_to_image(source_rectangle)
    }

    fn size(&self) -> dpi::PhysicalSize<u32> {
        self.inner.size()
    }

    /// Rule: a resize gives no pixels back; the charge keeps the largest
    /// size until the surface is freed ([`Charge`]). Servo records the new
    /// size before surfman makes the new surface, and drops surfman's error
    /// (`SoftwareRenderingContext::resize`, Servo 1879c93b): surfman 0.14.0
    /// `SwapChain::resize` can fail to make the new surface and keep the
    /// old one, and on success both exist during the swap, so `size()` does
    /// not confirm what the surface holds.
    fn resize(&self, size: dpi::PhysicalSize<u32>) {
        self.inner.resize(size);
        self.charge.resized(pixels(self.inner.size()));
    }

    fn present(&self) {
        self.inner.present();
    }

    fn make_current(&self) -> Result<(), surfman::Error> {
        self.inner.make_current()
    }

    fn gleam_gl_api(&self) -> Rc<dyn gleam::gl::Gl> {
        self.inner.gleam_gl_api()
    }

    fn glow_gl_api(&self) -> Arc<glow::Context> {
        self.inner.glow_gl_api()
    }

    fn create_texture(
        &self,
        surface: surfman::Surface,
    ) -> Option<(surfman::SurfaceTexture, u32, euclid::default::Size2D<i32>)> {
        self.inner.create_texture(surface)
    }

    fn destroy_texture(
        &self,
        surface_texture: surfman::SurfaceTexture,
    ) -> Option<surfman::Surface> {
        self.inner.destroy_texture(surface_texture)
    }

    fn connection(&self) -> Option<surfman::Connection> {
        self.inner.connection()
    }

    fn adapter(&self) -> Option<surfman::Adapter> {
        self.inner.adapter()
    }

    fn refresh_driver(&self) -> Option<Rc<dyn RefreshDriver>> {
        Some(self.driver.clone())
    }
}
