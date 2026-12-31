# Changelog

All notable changes from version 0.10.0 onward will be documented in this file.

This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased] v0.15.0

### Changed

- Quota forecasts now use an exponentially weighted moving average (EWMA) that smooths short bursts more in longer windows.
- Forecasts require 10 minutes of readings for the 5-hour window and 1 hour for the weekly window. Saved readings count after a restart, even when usage stays unchanged.
- Labels show whether quota will last until reset at the current pace.
- Countdowns round up to the next minute for durations under a day and to the next hour for longer durations.

### Fixed

- Login no longer repeats low-usage or exhausted alerts for a quota cycle that was already reported in a previous session.
- Retried automatic redemption when a manual confirmation blocked the expiry check.
- Refreshed usage after a banked reset completed while switching credentials files for the same account.
- Prevented delayed usage responses from triggering outdated quota alerts after a banked reset.
- Prevented duplicate account alerts while a window exhaustion alert is queued.
- Preserved quota alerts and reset tracking when another window with the same duration appears or disappears.
- Kept Refresh disabled until both a manual refresh and a banked reset redemption finish.
- Hid stale forecasts after a reset, predicted exhaustion, or a long gap between readings.

## v0.14.1 (2026-12-15)

### Changed

- Added window IDs to distinguish usage windows with the same label.
- Limited credentials files to 1 MiB. Larger files now show an error.

### Fixed

- Fixed missed automatic redemptions when two usage refreshes overlap.
- Preserved auto-redemption skip periods when the number of usage windows with the same duration changes.
- Fixed an incorrect “Pace: safe” estimate after a single usage reading.
- Excluded expired banked resets from the menu count.
- Fixed incorrect activity in idle periods after usage increased.
- Fixed arrow key navigation in the activity grid.
- Prevented redemption requests for resets that expire or become unavailable during confirmation.
- Stopped retrying missed reset notifications after the window runs out of quota again.
- Corrected the reset countdown and baseline marker when reopening the menu between usage refreshes.
- Fixed missing activity when the reported reset time changes by one second.

## v0.14.0 (2026-12-11)

### Added

- Added Russian localization (thanks to [falbue](https://github.com/falbue)).
- Added German localization.
- Added Spanish localization.

### Changed

- Reused API connections between requests to reduce connection setup overhead.
- Reduced CPU and memory use when refreshing large usage histories.
- Reduced activity grid processing time and delayed grid creation until there is activity to show.
- Reduced background processing when the usage menu is closed.
- Renamed the credentials file button to “Choose File…”.

### Fixed

- Fixed redeemed resets still appearing available when the next refresh fails.
- Refreshed usage after sign-in even when periodic updates are off.
- Kept usage history together for equivalent credentials paths.
- Resumed interrupted history imports when the original account returns.
- Included quota pace in the screen reader description of panel bars.
- Used regional date and time formats in reset confirmations.
- Fixed activity grid weekday headings in languages such as Chinese.
- Fixed delayed reset inventory updates after the system clock moves back.
- Fixed repeated usage alerts when the reset time changes by one second.
- Fixed missing usage alerts after the account changes in an inactive credentials file.
- Displayed link text without Markdown syntax or URLs in “What’s New”.
- Fixed activity grid arrow-key navigation in right-to-left layouts.
- Fixed usage baseline markers in right-to-left layouts.
- Fixed wrapped pace text to stay left-aligned.

## v0.13.0 (2026-11-26)

### Added

- Added a setting to select a local credentials file. The default is `~/.codex/auth.json`.
- Added optional alerts when quota runs low, runs out, or resets on schedule after exhaustion. The low-quota threshold is configurable.
- Added an About window in preferences with the version, release notes, credits, license, and project links.

### Changed

- The Refresh button updates both usage and banked resets.
- Replaced the configurable auto-redemption threshold with a fixed trigger below 2% remaining quota. Low-quota auto-redemption must be enabled again after upgrading.
- Replaced the auto-redemption window selector with a skip period before the scheduled reset for each window.
- The manual redemption dialog shows how soon a window will reset if it is within its skip period. Cancel has initial keyboard focus.
- Replaced the weekly activity chart with a four-week grid with six-hour blocks in the GNOME accent color.
- Kept cached usage and history separate by account and credentials file.
- Increased local usage history retention from 21 to 30 days.
- Moved popup warnings and errors above the footer. Improved readability and made keyboard focus easier to see.
- Improved screen reader access to panel quota values and the reset confirmation.

### Fixed

- Fixed preferences not opening on GNOME Shell 45 and 46.
- Fixed reset confirmation when GNOME animations are off.
- Prevented redemption if the active account changes after a banked reset is selected.
- Fixed low-quota auto-redemption missing a trigger during an expiry check or selecting the wrong reset when an expiry date is missing.
- Fixed the delay in checking banked resets after turning automatic redemption off and back on.
- Fixed expired resets and stale expiry times appearing when the menu opens.
- Fixed unavailable resets remaining in the menu after a redemption attempt.
- Fixed refreshes not timing out when a server sends data too slowly.
- Fixed the refresh interval control accepting values above 30 minutes.
- Disabled editing for preferences locked by system policy.
- Fixed usage predictions using history dated after the current snapshot.
- Fixed damaged history entries hiding valid usage history.
- Fixed partial writes truncating new usage history entries.
- Fixed pauses in GNOME Shell when processing large usage histories.
- Fixed the usage menu showing a full quota bar while loading.

## v0.12.0 (2026-11-13)

### Added

- Added GNOME Shell 51 compatibility.
- Added opt-in banked reset auto-redemption when any or a selected usage window falls below a configurable remaining percentage (default 2%).

### Changed

- Changed preferences to group appearance settings together and separate background refresh, with clearer labels and default-first dropdown options.
- Changed popup actions to a compact footer with the last refresh time and Refresh and Preferences icon buttons.
- Changed popup bar colors to reflect usage pace, matching the panel indicator.
- Changed popup pace text to use shorter, clearer quota predictions.
- Changed popup reset labels to show the reset date and time on a separate line.
- Changed duration text to omit zero-valued secondary units.
- Changed banked reset wording to consistently use "redeem" throughout the app and README.
- Changed the banked reset confirmation modal structure.

### Fixed

- Fixed the popup menu changing width when pace text or other content changes.
- Fixed banked reset redemption reporting success when Codex did not reset usage limits.
- Fixed reset confirmation dialogs remaining briefly after the extension is disabled.
- Fixed release and development archives omitting the license text.
- Fixed filesystem operations potentially blocking GNOME Shell on slow storage.
- Fixed usage history remaining on disk beyond its retention limits.

## v0.11.1 (2026-11-03)

### Changed

- Changed HTTP library loading to use the version selected by GNOME Shell.

## v0.11.0 (2026-11-03)

### Changed

- Changed panel bar colors to reflect usage pace rather than remaining capacity; popup bars are unchanged.
- Changed the refresh action label to “Refresh now” while retaining the last refresh time.

### Removed

- Removed the standalone installer in favor of GNOME Extensions and manual installation.
- Removed local disk caching of banked reset details.

## v0.10.1 (2026-10-31)

### Fixed

- Fixed requests and background tasks continuing after the extension was disabled.
- Fixed resource leaks and callbacks accessing closed preferences windows or destroyed panel indicators.

## v0.10.0 (2026-10-31)

### Added

- Added support for variable-length usage windows.
- Added circular panel usage bars with an independent choice of icon style.
- Added individual banked reset selection in the popup menu.
- Added a standalone release installer.

### Changed

- Updated the usage popup to use native GNOME Shell menus.
- Moved banked reset details from preferences to the popup menu.
- Changed the default usage display to remaining capacity.

### Fixed

- Fixed the popup closing during usage refreshes.
- Corrected duration formatting to use the two largest units.
- Fixed preferences window sizing to follow GNOME defaults.
