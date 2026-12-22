<div align="center">
  <h1>Codex Meter</h1>
  <p>Know how much Codex you have left and whether it will last</p>
  <p>
    <a href="https://extensions.gnome.org/extension/9993/codex-meter/"><img src="https://img.shields.io/gnome-extensions/v/codex-meter%40slobbe.github.io?label=GNOME%20Extensions&logo=gnome&color=blue" alt="GNOME Extensions version"></a>
    <a href="https://extensions.gnome.org/extension/9993/codex-meter/"><img src="https://img.shields.io/gnome-extensions/dt/codex-meter%40slobbe.github.io?logo=gnome&color=blue&label=Downloads" alt="GNOME Extensions downloads"></a>
    <a href="#requirements"><img src="https://img.shields.io/badge/Shell_versions-45--51-blue?logo=gnome" alt="GNOME Shell 45-51"></a>
  </p>
  <p>
    <a href="https://github.com/slobbe/codex-meter/blob/main/LICENSE"><img alt="GitHub License" src="https://img.shields.io/github/license/slobbe/codex-meter"></a>
    <a href="https://github.com/slobbe/codex-meter/actions/workflows/ci.yml"><img src="https://github.com/slobbe/codex-meter/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  </p>
</div>
<p align="center">
  <img src="docs/assets/preview.png" width="512" alt="Codex Meter showing OpenAI Codex usage limits and reset times in the GNOME top bar">
</p>

Codex Meter is a GNOME Shell extension for Linux that tracks your OpenAI Codex usage, remaining quota, and reset times. Monitor your 5-hour and weekly limits, get low-quota notifications, and see whether your quota is likely to last until the next reset.

## Features

- **5-hour and weekly usage limits:** See how much quota you have used or how much remains.
- **Reset times:** See when each usage limit resets.
- **Usage trends and forecasts:** Check whether your quota is likely to last until the next reset.
- **Low-quota alerts:** Get notified when your quota runs low, runs out, or becomes available again.
- **Banked resets:** Redeem resets manually or automatically before they expire or when quota runs low.
- **Customizable panel indicators:** Choose percentages, progress bars, or circular indicators.

### How forecasts work

Codex Meter divides the change in usage by the time between successful readings. It smooths these rates with an exponentially weighted moving average (EWMA). The 5-hour forecast reacts quickly to changes in pace. The weekly forecast gives more weight to earlier sessions.

| Usage window | EWMA half-life     | Readings needed | Maximum gap |
| ------------ | ------------------ | --------------- | ----------- |
| 5 hours      | 15 minutes         | 10 minutes      | 45 minutes  |
| Weekly       | 8 hours 24 minutes | 1 hour          | 24 hours    |

The half-life is 5% of the window (5 minutes to 24 hours). The minimum observation period is 1/30 of the window (10 minutes to 1 hour). The maximum gap is 15% of the window (45 minutes to 24 hours).

The forecast assumes the recent rate continues until reset. Unchanged readings slow the estimated rate. Failed requests do not count as idle time. Whole percentages can hide small changes, so estimates can shift when usage ticks up.

After a restart, Codex Meter reuses readings from the same account and window. A reset, a decrease in usage, or a gap beyond the maximum starts a new observation period. Saved history combines unchanged readings, so you may need fresh readings after a long idle period.

## Requirements

- GNOME Shell 45–51.
- [Codex CLI](https://developers.openai.com/codex/cli) or the [ChatGPT desktop app](https://chatgpt.com/download/) on the same computer.

Sign in with your ChatGPT account. API keys are not supported.

The default credentials file is `~/.codex/auth.json`. You can select a different file in Preferences.

## Installation

### GNOME Extensions (recommended)

[Install Codex Meter from GNOME Extensions](https://extensions.gnome.org/extension/9993/codex-meter/).

### Manual installation

Download the extension ZIP from the [latest release](https://github.com/slobbe/codex-meter/releases/latest). Open a terminal in the download folder and run:

```sh
gnome-extensions install --force codex-meter@slobbe.github.io-v*.zip
```

Log out and back in so GNOME Shell can detect the extension. Then enable it:

```sh
gnome-extensions enable codex-meter@slobbe.github.io
```

## Uninstallation

```sh
gnome-extensions uninstall codex-meter@slobbe.github.io
```

### Remove local data (optional)

To permanently delete usage history, cached data, and preferences from the default locations, run:

```sh
# Delete cached usage data.
rm -rf ~/.cache/codex-meter

# Delete usage history.
rm -rf ~/.local/state/codex-meter

# Reset extension preferences to their defaults.
dconf reset -f /org/gnome/shell/extensions/codex-meter/
```

These commands do not remove your default Codex credentials file (`~/.codex/auth.json`).

## Privacy

The extension uses your credentials to request usage limits and banked resets directly from ChatGPT. It does not store or change your credentials. It does not send them to third parties.

The extension can redeem resets on your behalf. Automatic redemption is off by default.

### Local data

Usage data is stored in these folders:

- `~/.cache/codex-meter`
- `~/.local/state/codex-meter`

The extension uses up to 30 days of usage history, with a maximum of 25,000 entries. It removes older entries from disk in batches.

## Limitations

The extension relies on ChatGPT backend endpoints. Changes to these endpoints can interrupt service.

## Troubleshooting

| Problem                                     | Solution                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| The extension does not appear in the panel. | Make sure the extension is enabled. Log out and back in.                           |
| Usage data does not load.                   | Check your internet connection. Check the credentials file path in Preferences.    |
| Authentication has expired.                 | Sign in again through Codex CLI or the ChatGPT desktop app.                        |
| The credentials file is missing.            | Check that your app stores credentials in a file. Select that file in Preferences. |

If the problem persists, [open an issue](https://github.com/slobbe/codex-meter/issues). Include your GNOME Shell version, Codex Meter version, and the error message.

> [!WARNING]
> Never share your authentication file or access tokens.

## Translations

Supported languages: English (default), German, Russian, and Spanish.

Want to add or improve a translation? [Open an issue](https://github.com/slobbe/codex-meter/issues) or submit a pull request with changes to the files in [`po/`](po/).

## Contributing

See the [contributing guide](CONTRIBUTING.md) to report bugs, suggest changes, or submit a pull request.

## Changelog

See the [changelog](CHANGELOG.md) for changes in each release.

## License

[GPL-3.0-or-later](LICENSE)

## Disclaimer

This extension is not affiliated with or endorsed by OpenAI.
