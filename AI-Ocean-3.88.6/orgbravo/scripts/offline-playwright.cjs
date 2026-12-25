// These local DOM tests need a software compositor on macOS under Seatbelt.
// Keep Chrome's renderer away from the host GPU, WindowServer and user profile.
const { chromium } = require(process.env.OFFLINE_PLAYWRIGHT_PACKAGE);

module.exports = {
  chromium: {
    launch(options = {}) {
      return chromium.launch({
        ...options,
        // Headless actionability checks need frames even while the host display is idle.
        args: [...(options.args ?? []), '--use-gl=angle', '--use-angle=swiftshader', '--disable-frame-rate-limit'],
      });
    },
  },
};
