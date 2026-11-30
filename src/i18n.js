// Shared with modules that also run in the standalone tests.
/** @type {(message: string) => string} */
let gettext = (message) => message;
/** @type {(singular: string, plural: string, count: number) => string} */
let ngettext = (singular, plural, count) => (count === 1 ? singular : plural);

/**
 * @param {{gettext: (message: string) => string,
 * ngettext: (singular: string, plural: string, count: number) => string}} extension
 */
export function useExtensionTranslations(extension) {
    gettext = extension.gettext.bind(extension);
    ngettext = extension.ngettext.bind(extension);
}

export function resetExtensionTranslations() {
    gettext = (message) => message;
    ngettext = (singular, plural, count) => (count === 1 ? singular : plural);
}

/** @param {string} message */
export function _(message) {
    return gettext(message);
}

/**
 * @param {string} singular
 * @param {string} plural
 * @param {number} count
 */
export function n_(singular, plural, count) {
    return ngettext(singular, plural, count);
}

/** Mark a message for extraction so it can be translated at display time. @param {string} message */
export function N_(message) {
    return message;
}

/** @param {string} message @param {...(string | number)} values */
export function format(message, ...values) {
    let nextIndex = 0;
    return message.replace(/%%|%(?:(\d+)\$)?[sd]/g, (token, position) => {
        if (token === "%%") return "%";
        return String(values[position === undefined ? nextIndex++ : Number(position) - 1]);
    });
}
