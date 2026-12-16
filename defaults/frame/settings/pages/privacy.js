export const privacyPage = {
  privacy(t) {
    return this.group(t, "Usage data", [
      this.row(t, "Usage data is off", "This fork of Herdr never collects or sends usage data. The telemetry setting in settings.json has no effect."),
    ]);
  },
};
