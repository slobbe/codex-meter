import GLib from "gi://GLib";
import { bindtextdomain } from "gettext";
import { getUsageWindowMetadata } from "../src/codex/usage/model.js";
import { _, useExtensionTranslations } from "../src/i18n.js";
import { createActivityGridViewModel } from "../src/panel/activity-grid-model.js";
import { formatDuration, formatUsageValue } from "../src/panel/view-model.js";

const [localeDir, language] = ARGV;
const domain = "codex-meter@slobbe.github.io";
bindtextdomain(domain, localeDir);
useExtensionTranslations({
    gettext: (message) => GLib.dgettext(domain, message),
    ngettext: (singular, plural, count) => GLib.dngettext(domain, singular, plural, count),
});

function equal(actual, expected) {
    if (actual !== expected) {
        throw new Error(`Expected "${expected}", got "${actual}"`);
    }
}

const russian = language === "ru";
equal(_("Preferences"), russian ? "Настройки" : "Preferences");
equal(formatDuration(5400), russian ? "1 ч 30 мин" : "1h 30m");
equal(formatUsageValue("25%", "left"), russian ? "Осталось 25%" : "25% left");
equal(
    createActivityGridViewModel(null).title,
    russian ? "Активность за 28 дней" : "Activity over 28 days",
);
equal(getUsageWindowMetadata(7200, true).label, russian ? "2 часа" : "2 hours");
equal(getUsageWindowMetadata(18000, true).label, russian ? "5 часов" : "5 hours");
equal(getUsageWindowMetadata(75600, true).label, russian ? "21 час" : "21 hours");
equal(getUsageWindowMetadata(18000).label, "5 hours");
print(`Gettext checks passed (${language})`);
