import { _ } from "../i18n.js";
import { isCodexError } from "../codex/error.js";

export function formatRefreshFailure(error) {
    if (isCodexError(error)) {
        return error.message;
    }
    return _("Codex usage refresh failed. Try again later.");
}
