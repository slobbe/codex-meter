import { N_ } from "../../i18n.js";
import { fetchJson } from "../../io/http.js";
import { createCodexAuthHeaders, getCodexCredentials } from "../auth/auth.js";
import { toUsageSnapshot } from "./response.js";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const CODEX_API_CONFIG = {
    messages: {
        malformedResponse: N_("Codex returned a malformed response."),
        unexpectedResponseFormat: N_("Codex returned an unexpected response format."),
        networkUnavailable: N_(
            "Codex usage could not be reached. Check your network and try again.",
        ),
        responseTooLarge: N_("Codex returned a response that is too large."),
        unauthorized: N_("Codex authentication expired. Please run `codex login` again."),
        refreshFailed: N_("Codex usage refresh failed. Try again later."),
        emptyResponse: N_("Codex returned an empty response."),
    },
};

export async function refreshCodexUsage(options = {}) {
    const cancellable = options.cancellable ?? null;
    cancellable?.set_error_if_cancelled();
    const credentials =
        options.credentials ?? (await getCodexCredentials(cancellable, options.credentialsPath));
    cancellable?.set_error_if_cancelled();
    const apiResponse = await fetchJson(CODEX_USAGE_URL, CODEX_API_CONFIG, {
        headers: createCodexAuthHeaders(credentials),
        cancellable,
    });

    await getCodexCredentials(cancellable, options.credentialsPath, credentials);
    return toUsageSnapshot(apiResponse);
}
