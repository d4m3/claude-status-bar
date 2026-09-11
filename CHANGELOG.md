# Changelog

## Unreleased

- Added `claudeUsageBar.warnThreshold` and `claudeUsageBar.dangerThreshold` settings to make the yellow/red status bar thresholds configurable (previously hardcoded at 70%/90%).
- Added a one-time warning notification when usage first crosses the danger threshold.
- Show the 7-day Opus usage window (`seven_day_opus`) in the tooltip and dashboard when present in the API response.
- Detect expired sessions (HTTP 401) and show a clearer "run `claude login`" message instead of a raw HTTP error.
- Guard against overlapping refreshes if a slow fetch is still in flight when the next interval or config change fires.
- Added a Content-Security-Policy to the dashboard webview and removed the inline `onclick` handler.
- Replaced the extension icon with a battery/fuel-gauge design.

## 1.0.0

- Initial release: status bar item showing model, 5-hour session usage, 7-day weekly usage, and workspace folder, with a webview dashboard and auto-refresh.
