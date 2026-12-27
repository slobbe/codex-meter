import GLib from "gi://GLib";
import { bindtextdomain } from "gettext";
import { getUsageWindowMetadata } from "../src/codex/usage/model.js";
import { _, useExtensionTranslations } from "../src/i18n.js";
import { createActivityGridViewModel } from "../src/panel/activity-grid-model.js";
import {
    createPanelBarViewModel,
    formatDuration,
    formatUsageValue,
} from "../src/panel/view-model.js";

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

const expected = {
    en: [
        "Preferences",
        "1h 30m",
        "25% left",
        "Activity over 28 days",
        "2 hours",
        "5 hours",
        "21 hours",
        "1 second",
        "2 seconds",
    ],
    ru: [
        "Настройки",
        "1 ч 30 мин",
        "Осталось 25%",
        "Активность за 28 дней",
        "2 часа",
        "5 часов",
        "21 час",
        "1 секунда",
        "2 секунды",
    ],
    de: [
        "Einstellungen",
        "1 Std. 30 Min.",
        "25% übrig",
        "Aktivität über 28 Tage",
        "2 Stunden",
        "5 Stunden",
        "21 Stunden",
        "1 Sekunde",
        "2 Sekunden",
    ],
    es: [
        "Preferencias",
        "1h 30m",
        "25% restante",
        "Actividad durante 28 días",
        "2 horas",
        "5 horas",
        "21 horas",
        "1 segundo",
        "2 segundos",
    ],
}[language];
const actual = [
    _("Preferences"),
    formatDuration(5400),
    formatUsageValue("25%", "left"),
    createActivityGridViewModel(null).title,
    getUsageWindowMetadata(7200, true).label,
    getUsageWindowMetadata(18000, true).label,
    getUsageWindowMetadata(75600, true).label,
    getUsageWindowMetadata(1, true).label,
    getUsageWindowMetadata(2, true).label,
];
equal(actual.length, expected.length);
for (const [index, value] of actual.entries()) equal(value, expected[index]);
equal(getUsageWindowMetadata(18000).label, "5 hours");
const panel = createPanelBarViewModel(
    { topPanelDisplayMode: "bars", percentDisplayMode: "left" },
    { quotas: [{ id: "session", label: "5 hours", limitWindowSeconds: 18000, usedPercent: 75 }] },
    null,
    { quotas: { session: { trend: "safe" } } },
);
const expectedPace = {
    en: "At this pace: lasts until reset",
    ru: "При таком темпе хватит до сброса",
    de: "Bei diesem Verbrauch: reicht bis zum Reset",
    es: "A este ritmo: durará hasta el restablecimiento",
}[language];
equal(panel.accessibleDescription, `${expected[5]}: ${expected[2]}. ${expectedPace}`);
if (language === "de") {
    equal(_("Codex Usage"), "Codex Nutzung");
    equal(_("resets in %s"), "Reset in %s");
    equal(_("Usage limit reset"), "Reset des Nutzungslimits");
}
print(`Gettext checks passed (${language})`);
