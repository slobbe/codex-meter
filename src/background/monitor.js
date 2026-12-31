import { _, format } from "../i18n.js";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import {
    getBackgroundRefreshIntervalSeconds,
    readBankedResetSkipMinutes,
    readSettings,
    SETTINGS_AUTO_APPLY_BANKED_RESET,
    SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE,
    SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES,
    SETTINGS_BANKED_RESET_SKIP_MINUTES,
    SETTINGS_USAGE_NOTIFICATIONS,
    SETTINGS_USAGE_NOTIFICATION_THRESHOLD,
} from "../preferences/settings.js";
import {
    getBankedResetSkipMinutes,
    getDistinctUsageQuotaLabel,
    getImminentResetSeconds,
} from "../codex/usage/model.js";
import { getCodexCredentials, hasSameCodexAccount } from "../codex/auth/auth.js";
import { UsageService } from "../codex/usage/service.js";
import { isCodexError } from "../codex/error.js";
import { isCancellationError } from "../io/files.js";
import { listCodexBankedResets, redeemCodexBankedReset } from "../codex/banked-resets/api.js";
import {
    BankedResetRedemptionError,
    selectCreditExpiringWithin,
    selectCreditToRedeem,
} from "../codex/banked-resets/response.js";
import { formatRefreshFailure } from "./refresh-error-message.js";

const BANKED_RESET_BACKGROUND_REFRESH_SECONDS = 20 * 60;
const BANKED_RESET_EXPIRY_RETRY_US = 60 * 1_000_000;
const BANKED_RESET_POPUP_COOLDOWN_US = 5 * 60 * 1_000_000;

const AUTO_APPLY_BANKED_RESET_WINDOW_MS = 60 * 60 * 1000;
const ACCOUNT_EXHAUSTION = Symbol("account exhaustion");
const FAILURE_LOG_INTERVAL_US = 60 * 60 * 1_000_000;

function notificationAccountIdentity(credentials) {
    if (!credentials) return null;
    if (credentials.accountFingerprint) return `account:${credentials.accountFingerprint}`;
    return `token:${GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256,
        JSON.stringify([credentials.accessToken, credentials.accountId]),
        -1,
    )}`;
}

export class CodexMonitor {
    onChange = null;
    _nextFailureLog = new Map();

    constructor(
        settings,
        notify,
        credentialsPath = undefined,
        usageNotificationState = { identity: null, states: new Map() },
        { bankedResetConsumes = new Map(), withdrawUsageAlerts = () => {}, historyAccess } = {},
    ) {
        this._settings = settings;
        this._credentialsPath = credentialsPath;
        this._notify = notify;
        this._withdrawUsageAlerts = withdrawUsageAlerts;
        const values = readSettings(settings);
        this._usageNotifications = values.usageNotifications;
        this._usageNotificationThreshold = values.usageNotificationThreshold;
        this._usageNotificationState = usageNotificationState;
        this._usageNotificationStates = usageNotificationState.states;
        this._autoApplyBankedReset = values.autoApplyBankedReset;
        this._autoApplyBankedResetOnUsage = values.autoApplyBankedResetOnUsage;

        this._bankedResetSkipMinutes = readBankedResetSkipMinutes(settings);
        this._usageService = new UsageService(credentialsPath, historyAccess);
        this._accountCredentials = null;
        this._accountReadSequence = 0;
        this._accountAppliedSequence = 0;
        this._accountGeneration = 0;
        this._credentialsMonitor = null;
        this._credentialsMonitorId = null;
        this._usageIntervalSeconds = values.backgroundRefreshIntervalSeconds;
        this._backgroundStarted = false;
        this._usageScheduleStarted = false;
        this._backgroundTimeoutId = null;
        this._nextUsageRefresh = Infinity;
        this._nextExpiryRefresh = Infinity;
        this._expiryRetryAt = Infinity;
        this._refreshPromise = null;
        this._refreshCancellable = null;
        this._lastUsageCredentials = null;
        this._usageUnauthorized = false;
        this._usageResetGeneration = 0;
        this._deferredUsageResets = [];
        this._snapshot = null;
        this._prediction = null;
        this._history = [];
        this._errorMessage = null;
        this._cachedFailureMessage = null;
        this._bankedResetRefresh = null;
        this._bankedResetConsumes = bankedResetConsumes;
        this._unverifiedBankedResetConsumes = new Map();
        this._bankedResetRecovery = null;
        this._bankedResetInventoryRecheck = null;
        this._bankedResetRefreshAttemptAt = null;
        this._autoApplyBankedResetCancellable = null;
        this._pendingExpiryCheck = false;
        this._pendingUsageReset = null;
        this._bankedResetSnapshot = null;
        this._bankedResetCredentials = null;
        this._bankedResetInventoryStale = false;
        this._bankedResetLoading = false;
        this._bankedResetError = null;
        this._preparingBankedReset = false;
        this._bankedResetPreparation = null;
        this._redeemingBankedReset = false;
        this._redeemBankedResetCancellable = null;
        this._dispatchedVerifiedConsume = false;
        this._lifecycleCancellable = new Gio.Cancellable();
        this._settingsSignalIds = this._connectSettings();
    }

    // Only fixed messages belong here: never retain account data or exception text.
    _logFailure(message, level = "warn") {
        const now = GLib.get_monotonic_time();
        if (now < (this._nextFailureLog.get(message) ?? 0)) return;
        this._nextFailureLog.set(message, now + FAILURE_LOG_INTERVAL_US);
        if (level === "error") console.error(message);
        else console.warn(message);
    }

    get state() {
        const inventoryStale = this._isBankedResetInventoryStale();
        return {
            snapshot: this._snapshot,
            prediction: this._prediction,
            history: this._history,
            errorMessage: this._errorMessage,
            cachedFailureMessage: this._cachedFailureMessage,
            bankedResetCount: inventoryStale
                ? null
                : (this._bankedResetSnapshot?.available_count ??
                  this._snapshot?.bankedResetCount ??
                  null),
            bankedResetSnapshot: inventoryStale ? null : this._bankedResetSnapshot,
            bankedResetLoading: this._bankedResetLoading,
            bankedResetError: this._bankedResetError,
            preparingBankedReset: this._preparingBankedReset,
            preparingBankedResetId: this._preparingBankedReset
                ? (this._bankedResetPreparation?.creditId ?? null)
                : null,
            redeemingBankedReset: this._redeemingBankedReset,
            bankedResetSkipMinutes: this._bankedResetSkipMinutes,
        };
    }

    start() {
        if (this._lifecycleCancellable.is_cancelled() || this._backgroundStarted) return;
        this._backgroundStarted = true;
        try {
            this._credentialsMonitor = Gio.File.new_for_path(
                this._usageService.credentialsPath,
            ).monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, this._lifecycleCancellable);
            this._credentialsMonitorId = this._credentialsMonitor.connect("changed", () => {
                void this._readAccount(this._lifecycleCancellable)
                    .catch(() => {})
                    .then(() => this._refreshUsageAfterCredentialsChange())
                    .catch(() => {
                        if (!this._lifecycleCancellable.is_cancelled())
                            this._logFailure("Refresh after credential change failed", "error");
                    });
            });
        } catch (_error) {
            // Request boundaries still check the credentials if a file monitor is unavailable.
        }
        const cache = this._loadCachedSnapshot().finally(() => {
            if (this._lifecycleCancellable.is_cancelled()) return;
            this._usageScheduleStarted = true;
            this._setNextUsageRefresh(GLib.get_monotonic_time());
            this._runBackgroundRefresh();
        });
        if (this._autoApplyBankedReset) this._nextExpiryRefresh = GLib.get_monotonic_time();
        this._runBackgroundRefresh(cache);
    }

    stop({ replacing = false } = {}) {
        if (this._lifecycleCancellable.is_cancelled()) return;
        this._lifecycleCancellable.cancel();
        if (this._credentialsMonitor) {
            if (this._credentialsMonitorId !== null) {
                this._credentialsMonitor.disconnect(this._credentialsMonitorId);
            }
            this._credentialsMonitor.cancel();
            this._credentialsMonitor = null;
            this._credentialsMonitorId = null;
        }
        this._accountCredentials = null;
        this._bankedResetCredentials = null;
        this._pendingUsageReset = null;
        this._bankedResetPreparation = null;
        this._removeBackgroundTimeout();
        this._autoApplyBankedResetCancellable?.cancel();
        this._refreshCancellable?.cancel();
        this._refreshCancellable = null;
        this._bankedResetRefresh?.cancellable.cancel();
        this._unverifiedBankedResetConsumes.clear();

        // A replacement must not mistake local cancellation for a settled server request.
        if (!replacing || !this._dispatchedVerifiedConsume)
            this._redeemBankedResetCancellable?.cancel();
        this._redeemBankedResetCancellable = null;
        for (const id of this._settingsSignalIds) this._settings.disconnect(id);
        this._settingsSignalIds = [];
        // Discarded observations must not leave old reset eligibility on this path.
        for (const { snapshot } of this._deferredUsageResets) {
            for (const quota of snapshot.quotas) {
                const state = this._usageNotificationStates.get(quota.notificationId ?? quota.id);
                if (state) state.observedExhausted = false;
            }
        }
        // The extension retains this path's state across monitor replacements.
        this._usageNotificationState = null;
        this._usageNotificationStates = null;
        this._deferredUsageResets = [];
        this.onChange = null;
    }

    _removeBackgroundTimeout() {
        if (this._backgroundTimeoutId === null) return;
        GLib.source_remove(this._backgroundTimeoutId);
        this._backgroundTimeoutId = null;
    }

    _setNextUsageRefresh(now) {
        this._nextUsageRefresh =
            this._usageIntervalSeconds > 0
                ? now + this._usageIntervalSeconds * 1_000_000
                : Infinity;
    }

    get _expiryDeadline() {
        return Math.min(this._nextExpiryRefresh, this._expiryRetryAt);
    }

    _runBackgroundRefresh(cache = null) {
        if (!this._backgroundStarted || this._lifecycleCancellable.is_cancelled()) return;
        this._removeBackgroundTimeout();
        const now = GLib.get_monotonic_time();
        // Startup can share expiry inventory, but only cache completion arms periodic usage.
        const usageDue = cache !== null || this._nextUsageRefresh <= now;
        const expiryDue =
            this._expiryDeadline <= now && !this._autoApplyBankedResetCancellable?.is_cancelled();
        if (usageDue && cache === null) this._setNextUsageRefresh(now);
        if (expiryDue) {
            this._expiryRetryAt = Infinity;
            this._nextExpiryRefresh = now + BANKED_RESET_BACKGROUND_REFRESH_SECONDS * 1_000_000;
        }
        // Let an interrupted check release inventory before starting a new expiry check.
        const nextExpiry = this._expiryDeadline > now ? this._expiryDeadline : Infinity;
        const next = Math.min(this._nextUsageRefresh, nextExpiry);
        if (next !== Infinity) {
            this._backgroundTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                Math.max(1, Math.ceil((next - now) / 1000)),
                () => {
                    this._backgroundTimeoutId = null;
                    this._runBackgroundRefresh();
                    return GLib.SOURCE_REMOVE;
                },
            );
        }
        if (usageDue || expiryDue) {
            void this._refreshInBackground(usageDue, expiryDue, cache).catch(() => {
                if (!this._lifecycleCancellable.is_cancelled())
                    this._logFailure("Background refresh failed", "error");
            });
        }
    }

    async _refreshInBackground(usageDue, expiryDue, cache) {
        if (expiryDue && this._bankedResetPreparation) {
            this._bankedResetPreparation.retryExpiry = true;
            expiryDue = false;
        }
        if (
            usageDue &&
            expiryDue &&
            this._autoApplyBankedResetOnUsage &&
            this._canStartAutoApply()
        ) {
            await this._refreshBankedResetsForAutoApply(null, {
                usageRefresh: cache ? cache.then(() => this._refreshUsage()) : this._refreshUsage(),
            });
            return;
        }
        await Promise.all([
            expiryDue && this._refreshBankedResetsForAutoApply(),
            usageDue && (cache ? cache.then(() => this.refreshUsage()) : this.refreshUsage()),
        ]);
    }

    refreshOnMenuOpen() {
        return this.refreshBankedResets({ forMenu: true });
    }

    async refreshManually() {
        try {
            if (this._autoApplyBankedResetOnUsage && this._canStartAutoApply()) {
                await this._refreshBankedResetsForAutoApply(null, {
                    usageRefresh: this._refreshUsage(),
                    checkExpiry: false,
                });
            } else {
                const results = await Promise.allSettled([
                    this.refreshUsage(),
                    this.refreshBankedResets(),
                ]);
                if (
                    results.some(
                        (result) =>
                            result.status === "rejected" && !isCancellationError(result.reason),
                    )
                )
                    this._logFailure("Manual refresh failed");
            }
        } catch (error) {
            if (!isCancellationError(error)) this._logFailure("Manual refresh failed");
        }
    }

    async refreshUsage({ expectedCredentials = null } = {}) {
        if (this._refreshPromise) {
            await this._refreshPromise;
            return;
        }
        const snapshot = await this._refreshUsage(expectedCredentials);
        if (snapshot && this._usageNeedsBankedReset(snapshot)) {
            await this._refreshBankedResetsForAutoApply(snapshot);
        }
    }

    async _refreshUsage(expectedCredentials = null) {
        if (this._lifecycleCancellable.is_cancelled()) return;
        if (this._refreshPromise) return await this._refreshPromise;
        this._refreshCancellable = new Gio.Cancellable();
        this._refreshCredentials = null;
        this._refreshPromise = this._refreshUsageOnce(
            this._refreshCancellable,
            expectedCredentials,
        );
        try {
            return await this._refreshPromise;
        } finally {
            // Release the refresh promise before redemption requests its own fresh usage.
            this._refreshPromise = null;
            this._refreshCancellable = null;
            this._refreshCredentials = null;
        }
    }

    async refreshBankedResets({ forMenu = false, expectedCredentials = null } = {}) {
        if (this._lifecycleCancellable.is_cancelled()) return null;
        const generation = this._accountGeneration;
        const pending = this._bankedResetRefresh;
        if (pending) {
            if (!forMenu) pending.force = true;
            const response = await pending.promise;
            const wanted = expectedCredentials ?? this._accountCredentials;
            if (!hasSameCodexAccount(wanted, this._accountCredentials)) return null;
            if (generation !== this._accountGeneration) return null;
            if (
                pending.generation !== this._accountGeneration ||
                (pending.credentials && !hasSameCodexAccount(wanted, pending.credentials))
            ) {
                return await this.refreshBankedResets({ forMenu, expectedCredentials });
            }
            return response;
        }
        const cancellable = new Gio.Cancellable();
        const followTransitionFrom = expectedCredentials ? null : this._accountCredentials;
        const request = {
            cancellable,
            generation,
            credentials: null,
            force: !forMenu,
            promise: null,
        };
        const isCurrent = () =>
            request.generation === this._accountGeneration &&
            !this._lifecycleCancellable.is_cancelled() &&
            !cancellable.is_cancelled();
        this._bankedResetRefresh = request;
        // Assign before notifying listeners so reentrant refreshes share this request too.
        request.promise = Promise.resolve().then(async () => {
            let changed = false;
            try {
                if (
                    expectedCredentials &&
                    (!isCurrent() ||
                        !hasSameCodexAccount(expectedCredentials, this._accountCredentials))
                )
                    return null;
                const credentials = await this._readAccount(cancellable, {
                    owner: request,
                    followTransitionFrom,
                });
                if (
                    !isCurrent() ||
                    !hasSameCodexAccount(credentials, this._accountCredentials) ||
                    (expectedCredentials && !hasSameCodexAccount(expectedCredentials, credentials))
                ) {
                    return null;
                }
                request.credentials = credentials;
                const verified = Boolean(credentials.accountFingerprint);
                if (verified && this._bankedResetConsumeFor(credentials)?.pending.size) return null;
                const recheck = this._bankedResetRecheckFor(credentials);
                const now = GLib.get_monotonic_time();
                if (
                    !request.force &&
                    !this._isBankedResetInventoryStale() &&
                    this._bankedResetRefreshAttemptAt !== null &&
                    now - this._bankedResetRefreshAttemptAt < BANKED_RESET_POPUP_COOLDOWN_US
                )
                    return this._bankedResetSnapshot;
                // Only cool down popup requests when no inventory invalidation is outstanding.
                this._bankedResetRefreshAttemptAt = now;
                changed = true;
                this._bankedResetLoading = true;
                this._bankedResetError = null;
                this._emitChange();
                cancellable.set_error_if_cancelled();
                const response = await listCodexBankedResets({
                    cancellable,
                    credentials,
                    credentialsPath: this._credentialsPath,
                });
                cancellable.set_error_if_cancelled();
                if (!isCurrent() || !hasSameCodexAccount(credentials, this._accountCredentials))
                    return null;
                if (
                    verified &&
                    (this._bankedResetConsumeFor(credentials)?.pending.size ||
                        this._bankedResetRecheckFor(credentials) !== recheck)
                )
                    return null;
                this._bankedResetSnapshot = response;
                this._bankedResetInventoryRecheck = recheck;
                this._bankedResetCredentials = credentials;
                this._bankedResetInventoryStale = false;
                if (recheck) recheck.inventoryFresh = true;
                return response;
            } catch (error) {
                if (!isCancellationError(error) && isCurrent() && request.credentials) {
                    await this._readAccount(cancellable, { canApply: isCurrent }).catch(() => {});
                    if (
                        isCurrent() &&
                        hasSameCodexAccount(request.credentials, this._accountCredentials)
                    ) {
                        this._bankedResetError = formatBankedResetPreparationFailure(error);
                        changed = true;
                    }
                }
                return null;
            } finally {
                this._bankedResetRefresh = null;
                this._bankedResetLoading = false;
                if (
                    changed &&
                    request.generation === this._accountGeneration &&
                    !this._lifecycleCancellable.is_cancelled()
                )
                    this._emitChange();
            }
        });
        return await request.promise;
    }

    async prepareBankedReset(creditId) {
        if (
            this._lifecycleCancellable.is_cancelled() ||
            this._preparingBankedReset ||
            this._bankedResetPreparation ||
            this._redeemingBankedReset
        )
            return null;
        // Ownership spans the fetch, confirmation dialog, and manual redemption.
        const preparation = {
            creditId,
            credentials: null,
            accountChanged: false,
            retryExpiry: this._pendingExpiryCheck,
        };
        this._pendingExpiryCheck = false;
        const selectionCredentials = this._bankedResetCredentials;
        this._bankedResetPreparation = preparation;
        let prepared = false;
        this._preparingBankedReset = true;
        const ownsInventoryRefresh = !this._bankedResetRefresh;
        this._emitChange();
        try {
            const response = await this.refreshBankedResets();
            if (
                this._lifecycleCancellable.is_cancelled() ||
                this._bankedResetPreparation !== preparation
            )
                return null;
            if (!response) {
                this._notify(
                    this._bankedResetError ??
                        _("Unable to load banked Codex reset details. Try again later."),
                );
                return null;
            }
            const credentials = this._bankedResetCredentials;
            if (
                preparation.accountChanged ||
                this._bankedResetSnapshot !== response ||
                (selectionCredentials && !hasSameCodexAccount(selectionCredentials, credentials))
            ) {
                this._notify(
                    _("The Codex account changed. Choose a reset from the current account."),
                );
                return null;
            }
            const credit = this._validateManualBankedReset(creditId);
            if (!credit) return null;
            preparation.credentials = credentials;
            prepared = true;
            return credit;
        } finally {
            if (!prepared && this._bankedResetPreparation === preparation) {
                this.cancelBankedResetPreparation();
            }
            // Manual validation reports failures via notification, not a second inventory row.
            if (ownsInventoryRefresh) this._bankedResetError = null;
            this._preparingBankedReset = false;
            if (!this._lifecycleCancellable.is_cancelled()) this._emitChange();
        }
    }

    _validateManualBankedReset(creditId) {
        if (this._bankedResetPreparation?.accountChanged) {
            this._notify(_("The Codex account changed. Choose a reset from the current account."));
            return null;
        }
        const credit = this._bankedResetSnapshot?.credits.find((credit) => credit.id === creditId);
        const expiresAt = Date.parse(credit?.expires_at ?? "");
        if (
            credit?.status === "available" &&
            (!Number.isFinite(expiresAt) || expiresAt > Date.now())
        )
            return credit;
        this._notify(
            _("The selected banked Codex reset is no longer available. Choose another reset."),
        );
        return null;
    }

    cancelBankedResetPreparation() {
        if (this._redeemingBankedReset) return;
        const preparation = this._bankedResetPreparation;
        this._bankedResetPreparation = null;
        if (preparation?.retryExpiry && !preparation.accountChanged && this._autoApplyBankedReset) {
            // Give the user time after dismissal; never redeem from the confirmation inventory.
            this._expiryRetryAt = GLib.get_monotonic_time() + BANKED_RESET_EXPIRY_RETRY_US;
            this._runBackgroundRefresh();
        }
    }

    async redeemBankedReset(creditId) {
        const preparation = this._bankedResetPreparation;
        if (preparation?.creditId !== creditId || !preparation?.credentials) return;
        if (preparation.accountChanged) {
            this.cancelBankedResetPreparation();
            this._notify(_("The Codex account changed. Choose a reset from the current account."));
            return;
        }
        await this._redeemBankedReset(creditId, preparation.credentials);
    }

    async _redeemBankedReset(creditId, credentials, automatic = null) {
        if (this._lifecycleCancellable.is_cancelled() || this._redeemingBankedReset) return;
        const consumeCancellable = new Gio.Cancellable();
        const preparation = this._bankedResetPreparation;
        const generation = this._accountGeneration;
        const isCurrent = () =>
            generation === this._accountGeneration &&
            !this._lifecycleCancellable.is_cancelled() &&
            !consumeCancellable.is_cancelled();
        this._redeemingBankedReset = true;
        this._redeemBankedResetCancellable = consumeCancellable;
        try {
            this._emitChange();
            const [consumes, key] = this._bankedResetConsumeKey(credentials);
            let consume = null;
            let failure = null;
            // A settings change can stop preflight, but not a consume already sent.
            try {
                await redeemCodexBankedReset(creditId, {
                    cancellable: automatic?.cancellable ?? consumeCancellable,
                    isEligible:
                        automatic?.isEligible ??
                        (() => Boolean(this._validateManualBankedReset(creditId))),
                    consumeCancellable,
                    credentials,
                    credentialsPath: this._credentialsPath,
                    onDispatch: () => {
                        if (
                            !isCurrent() ||
                            preparation?.accountChanged ||
                            !hasSameCodexAccount(credentials, this._accountCredentials)
                        )
                            return false;
                        consume = consumes.get(key) ?? {
                            pending: new Set(),
                            recheck: null,
                            settled: null,
                            settle: null,
                        };
                        if (consume.recheck) consume.recheck = emptyBankedResetRecheck();
                        this._dispatchedVerifiedConsume = Boolean(credentials.accountFingerprint);
                        if (this._dispatchedVerifiedConsume && !consume.pending.size) {
                            consume.settled = new Promise((resolve) => {
                                consume.settle = resolve;
                            });
                        }
                        consume.pending.add(consumeCancellable);
                        consumes.set(key, consume);
                        if (this._dispatchedVerifiedConsume) {
                            // A UI callback must not interrupt a consume after ownership is registered.
                            try {
                                this._emitChange();
                            } catch (_error) {
                                this._logFailure(
                                    "Unable to publish banked reset dispatch",
                                    "error",
                                );
                            }
                        }
                    },
                });
            } catch (error) {
                failure = error;
            }
            const ambiguous =
                consume && failure && !(failure instanceof BankedResetRedemptionError);
            const unavailable =
                failure instanceof BankedResetRedemptionError &&
                ["no_credit", "already_redeemed"].includes(failure.outcome);
            const recheck =
                consume &&
                (!failure || ambiguous || (unavailable && credentials.accountFingerprint))
                    ? emptyBankedResetRecheck()
                    : null;
            if (consume) {
                consume.pending.delete(consumeCancellable);
                if (recheck) consume.recheck = recheck;
                if (!consume.pending.size) {
                    if (!consume.recheck) consumes.delete(key);
                    consume.settle?.();
                    consume.settle = null;
                }
                this._dispatchedVerifiedConsume = false;
            }
            if (!isCurrent() || (!consume && (!failure || automatic?.cancellable.is_cancelled())))
                return;
            if (!failure && hasSameCodexAccount(credentials, this._accountCredentials)) {
                this._usageResetGeneration++;
                this._invalidateBankedResetInventory();
            }
            // Preflight can discover a new account without dispatching a consume.
            // Report that failure while still rejecting stale consume results.
            const preflightOwner = !consume && failure && !automatic ? { generation } : null;
            const current = await this._readAccount(consumeCancellable, {
                owner: preflightOwner,
                canApply: isCurrent,
            }).catch(() => null);
            const ownsPreflightFailure =
                preflightOwner?.generation === this._accountGeneration &&
                !consumeCancellable.is_cancelled() &&
                !this._lifecycleCancellable.is_cancelled();
            if (!isCurrent() && !ownsPreflightFailure) return;
            const sameAccount =
                hasSameCodexAccount(current, credentials) &&
                hasSameCodexAccount(this._accountCredentials, credentials);
            if (failure) {
                if (consume && !sameAccount) return;
                if (!isCancellationError(failure)) {
                    if (automatic) this._logFailure("Unable to auto-redeem Codex banked reset");
                    else this._notify(formatBankedResetFailure(failure));
                }
                if (sameAccount && (ambiguous || unavailable)) {
                    const pending = this._bankedResetRefresh;
                    this._invalidateBankedResetInventory();
                    if (unavailable) {
                        await pending?.promise;
                        if (isCurrent()) {
                            await this.refreshBankedResets({ expectedCredentials: credentials });
                        }
                    }
                }
                return;
            }
            if (!sameAccount) return;
            this._deferredUsageResets = [];
            // Banked resets reset usage limits without identifying affected windows.
            for (const state of this._usageNotificationStates.values()) {
                state.observedExhausted = false;
            }
            this._notify(automatic?.message ?? _("Banked Codex reset redeemed."));
            // Older requests must finish before the post-redemption refreshes start.
            await Promise.all([this._refreshPromise, this._bankedResetRefresh?.promise]);
            if (!isCurrent() || !hasSameCodexAccount(credentials, this._accountCredentials)) return;
            await Promise.all([
                this.refreshUsage({ expectedCredentials: credentials }),
                this.refreshBankedResets({ expectedCredentials: credentials }),
            ]);
            this._clearBankedResetRecheck(credentials, recheck);
        } finally {
            if (this._redeemBankedResetCancellable === consumeCancellable) {
                this._redeemBankedResetCancellable = null;
            }
            this._bankedResetPreparation = null;
            if (!this._lifecycleCancellable.is_cancelled()) {
                this._redeemingBankedReset = false;
                const deferredResets = this._deferredUsageResets;
                this._deferredUsageResets = [];
                for (const { snapshot, observedAt } of deferredResets) {
                    this._notifyUsageResets(snapshot, observedAt);
                }
                if (generation !== this._accountGeneration)
                    this._recoverBankedResetInventory(this._accountCredentials);
                this._emitChange();
            }
        }
    }

    _bankedResetConsumeKey(credentials) {
        // Only the verified fingerprint can carry a recheck across monitors.
        return credentials.accountFingerprint
            ? [this._bankedResetConsumes, credentials.accountFingerprint]
            : [
                  this._unverifiedBankedResetConsumes,
                  JSON.stringify([credentials.accountId, credentials.accessToken]),
              ];
    }

    _bankedResetConsumeFor(credentials) {
        const [consumes, key] = this._bankedResetConsumeKey(credentials);
        return consumes.get(key);
    }

    _bankedResetRecheckFor(credentials) {
        const consume = this._bankedResetConsumeFor(credentials);
        // Only requests started after the last consume settled can count as fresh.
        if (!consume?.pending.size) return consume?.recheck;
    }

    _clearBankedResetRecheck(credentials, recheck) {
        if (!recheck?.inventoryFresh || !recheck.usageFresh) return false;
        if (this._bankedResetRecheckFor(credentials) !== recheck) return false;
        const [consumes, key] = this._bankedResetConsumeKey(credentials);
        return consumes.delete(key);
    }

    _isBankedResetInventoryStale() {
        if (this._bankedResetInventoryStale) return true;
        const credentials = this._accountCredentials;
        if (!credentials?.accountFingerprint) return false;
        const consume = this._bankedResetConsumeFor(credentials);
        return Boolean(
            consume?.pending.size ||
            (consume?.recheck && consume.recheck !== this._bankedResetInventoryRecheck),
        );
    }

    _recoverBankedResetInventory(credentials) {
        if (!credentials?.accountFingerprint || this._redeemingBankedReset) return;
        const settled = this._bankedResetConsumeFor(credentials)?.settled;
        if (
            !settled ||
            settled === this._bankedResetRecovery?.settled ||
            !this._isBankedResetInventoryStale()
        )
            return;
        // The retiring monitor can settle the request, but only the active one can refresh.
        const recovery = { settled };
        this._bankedResetRecovery = recovery;
        void settled
            .then(async () => {
                if (this._lifecycleCancellable.is_cancelled()) return;
                // Neither pre-settlement request can supply the post-redemption state.
                await Promise.all([this._refreshPromise, this._bankedResetRefresh?.promise]);
                if (
                    this._lifecycleCancellable.is_cancelled() ||
                    this._bankedResetRecovery !== recovery ||
                    !hasSameCodexAccount(credentials, this._accountCredentials)
                )
                    return;
                const recheck = this._bankedResetRecheckFor(credentials);
                const refreshInventory =
                    this._isBankedResetInventoryStale() || !this._bankedResetSnapshot;
                await Promise.all([
                    refreshInventory &&
                        this.refreshBankedResets({ expectedCredentials: credentials }),
                    recheck && !recheck.usageFresh && this._refreshUsage(credentials),
                ]);
                if (
                    this._lifecycleCancellable.is_cancelled() ||
                    this._bankedResetRecovery !== recovery
                )
                    return;
                this._clearBankedResetRecheck(credentials, recheck);
                if (!refreshInventory) this._emitChange();
            })
            .catch(() => {
                if (!this._lifecycleCancellable.is_cancelled())
                    this._logFailure("Banked reset inventory recovery failed", "error");
            });
    }

    _invalidateBankedResetInventory() {
        this._bankedResetSnapshot = null;
        this._bankedResetCredentials = null;
        this._bankedResetInventoryStale = true;
        this._bankedResetRefreshAttemptAt = null;
        this._bankedResetRefresh?.cancellable.cancel();
        this._emitChange();
    }

    async _readAccount(
        cancellable,
        { owner = null, canApply = null, followTransitionFrom = null } = {},
    ) {
        const isActive = () =>
            (canApply?.() ?? true) &&
            !cancellable?.is_cancelled() &&
            !this._lifecycleCancellable.is_cancelled();
        if (!isActive()) return null;
        const sequence = ++this._accountReadSequence;
        const generation = owner?.generation ?? this._accountGeneration;
        // Watcher reads observe account transitions; a request's read must still own its visit.
        const isCurrent = () =>
            isActive() && ((!owner && !canApply) || generation === this._accountGeneration);
        const apply = (credentials, message = null) => {
            if (sequence <= this._accountAppliedSequence) return;
            this._accountAppliedSequence = sequence;
            this._setAccount(credentials, message, owner);
        };
        let credentials;
        try {
            credentials = await getCodexCredentials(cancellable, this._credentialsPath);
        } catch (error) {
            if (isCurrent() && !isCancellationError(error))
                apply(null, formatRefreshFailure(error));
            throw error;
        }
        if (!isCurrent()) {
            // An unpinned initial read can join a sibling that confirmed one new account.
            // Do not apply the late read, revive the previous account, or adopt after A → B → A.
            const current = this._accountCredentials;
            if (
                owner &&
                followTransitionFrom &&
                isActive() &&
                this._accountGeneration === generation + 1 &&
                !hasSameCodexAccount(followTransitionFrom, current) &&
                hasSameCodexAccount(credentials, current)
            ) {
                owner.generation = this._accountGeneration;
                return current;
            }
            return null;
        }
        apply(credentials);
        return credentials;
    }

    async _refreshUsageAfterCredentialsChange() {
        if (!this._usageScheduleStarted || this._lifecycleCancellable.is_cancelled()) return;
        if (this._refreshPromise) {
            const pendingCredentials = this._refreshCredentials;
            if (
                pendingCredentials &&
                !hasSameCodexAccount(pendingCredentials, this._accountCredentials)
            ) {
                this._refreshCancellable.cancel();
            }
            await this._refreshPromise;
        }
        const credentials = this._accountCredentials;
        if (
            credentials &&
            (!hasSameCodexAccount(this._lastUsageCredentials, credentials) ||
                (this._usageUnauthorized &&
                    this._lastUsageCredentials?.accessToken !== credentials.accessToken))
        ) {
            await this.refreshUsage({ expectedCredentials: credentials });
        }
    }

    _setAccount(credentials, errorMessage = null, owner = null) {
        const previous =
            this._usageNotificationState.identity ??
            notificationAccountIdentity(this._accountCredentials);
        const identity = notificationAccountIdentity(credentials);
        const changed = previous && previous !== identity;
        // A return to the same account does not revive work from its previous visit.
        if (changed) this._accountGeneration++;
        if (owner) owner.generation = this._accountGeneration;
        this._accountCredentials = credentials;
        this._usageNotificationState.identity = identity;
        if (!changed) {
            this._recoverBankedResetInventory(credentials);
            if (!previous && this._errorMessage !== errorMessage) {
                this._errorMessage = errorMessage;
                this._emitChange();
            }
            return;
        }

        this._lastUsageCredentials = null;
        this._usageUnauthorized = false;
        this._snapshot = null;
        this._prediction = null;
        this._history = [];
        this._errorMessage = errorMessage;
        this._cachedFailureMessage = null;
        this._bankedResetSnapshot = null;
        this._bankedResetInventoryRecheck = null;
        this._bankedResetRecovery = null;
        this._expiryRetryAt = Infinity;
        this._bankedResetCredentials = null;
        this._bankedResetInventoryStale = false;
        this._bankedResetRefreshAttemptAt = null;
        this._bankedResetError = null;
        this._bankedResetLoading = false;
        if (this._bankedResetPreparation) this._bankedResetPreparation.accountChanged = true;
        this._autoApplyBankedResetCancellable?.cancel();
        this._withdrawUsageAlerts();
        this._usageNotificationStates.clear();
        this._deferredUsageResets = [];
        this._recoverBankedResetInventory(credentials);
        this._emitChange();
    }

    _connectSettings() {
        const ids = [];
        const connect = (key, callback) =>
            ids.push(this._settings.connect(`changed::${key}`, callback));
        connect(SETTINGS_USAGE_NOTIFICATIONS, () => {
            this._usageNotifications = this._settings.get_boolean(SETTINGS_USAGE_NOTIFICATIONS);
            this._usageNotificationStates.clear();
            this._deferredUsageResets = [];
        });
        connect(SETTINGS_USAGE_NOTIFICATION_THRESHOLD, () => {
            this._usageNotificationThreshold = this._settings.get_uint(
                SETTINGS_USAGE_NOTIFICATION_THRESHOLD,
            );
        });
        connect(SETTINGS_AUTO_APPLY_BANKED_RESET, () => {
            const enabled = this._settings.get_boolean(SETTINGS_AUTO_APPLY_BANKED_RESET);
            const wasEnabled = this._autoApplyBankedReset;
            this._autoApplyBankedReset = enabled;
            if (enabled === wasEnabled) return;
            this._expiryRetryAt = Infinity;
            this._nextExpiryRefresh = enabled ? GLib.get_monotonic_time() : Infinity;
            // Keep a shared check alive if the other trigger can still use it.
            if (!enabled && !this._autoApplyBankedResetOnUsage)
                this._autoApplyBankedResetCancellable?.cancel();
            this._runBackgroundRefresh();
        });
        connect(SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE, () => {
            this._autoApplyBankedResetOnUsage = readSettings(
                this._settings,
            ).autoApplyBankedResetOnUsage;
            if (!this._autoApplyBankedReset) this._autoApplyBankedResetCancellable?.cancel();
        });
        connect(SETTINGS_BANKED_RESET_SKIP_MINUTES, () => {
            this._bankedResetSkipMinutes = readBankedResetSkipMinutes(this._settings);
        });
        connect(SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES, () => {
            this._usageIntervalSeconds = getBackgroundRefreshIntervalSeconds(this._settings);
            if (!this._usageScheduleStarted) return;
            this._setNextUsageRefresh(GLib.get_monotonic_time());
            this._runBackgroundRefresh();
        });
        return ids;
    }

    async _refreshUsageOnce(cancellable = this._lifecycleCancellable, expectedCredentials = null) {
        const { owner, isCurrent, isActive } = this._usageRequest(cancellable);
        if (
            !isCurrent() ||
            (expectedCredentials &&
                !hasSameCodexAccount(expectedCredentials, this._accountCredentials))
        )
            return;
        const credentials = await this._readAccount(cancellable, {
            owner,
            canApply: isActive,
            followTransitionFrom: expectedCredentials ? null : this._accountCredentials,
        }).catch(() => null);
        if (
            !isCurrent() ||
            !hasSameCodexAccount(credentials, this._accountCredentials) ||
            (expectedCredentials && !hasSameCodexAccount(expectedCredentials, credentials))
        )
            return;

        this._refreshCredentials = credentials;
        const recovering =
            !this._lastUsageCredentials ||
            (this._usageUnauthorized &&
                this._lastUsageCredentials.accessToken !== credentials.accessToken);
        this._lastUsageCredentials = credentials;
        this._usageUnauthorized = false;
        if (recovering && (this._errorMessage || this._cachedFailureMessage)) {
            this._setUsageFailure(null);
            this._emitChange();
        }
        const { ownsResult, recheck } = this._usageResultOwner(credentials, isCurrent);
        if (!ownsResult()) return;
        const options = { cancellable, credentials };
        let snapshot;
        try {
            snapshot = await this._usageService.refresh(options);
        } catch (error) {
            if (!isCancellationError(error) && ownsResult()) {
                await this._publishUsageFailure(error, options, ownsResult);
            }
            return;
        }
        if (!ownsResult()) return;
        const validated = await this._hydrateUsageSnapshot(snapshot, options, ownsResult);
        const canPublish = () => ownsResult() && this._snapshot === snapshot;
        if (!validated || !canPublish()) return;

        this._setUsageFailure(null);
        if (recheck) recheck.usageFresh = true;
        try {
            this._notifyUsage(snapshot);
        } finally {
            if (canPublish()) this._emitChange();
        }
        return canPublish() ? snapshot : undefined;
    }

    _usageRequest(cancellable) {
        const owner = { generation: this._accountGeneration };
        const resetGeneration = this._usageResetGeneration;
        const isActive = () =>
            resetGeneration === this._usageResetGeneration &&
            !this._lifecycleCancellable.is_cancelled() &&
            !cancellable.is_cancelled();
        const isCurrent = () => isActive() && owner.generation === this._accountGeneration;
        return { owner, isCurrent, isActive };
    }

    _usageResultOwner(credentials, isCurrent) {
        const recheck = this._bankedResetRecheckFor(credentials);
        // A consume can settle on a retiring monitor, without changing our generation.
        const ownsResult = () =>
            isCurrent() &&
            (!credentials.accountFingerprint ||
                this._bankedResetRecheckFor(credentials) === recheck);
        return { ownsResult, recheck };
    }

    _setUsageFailure(message, hasCachedSnapshot = false) {
        this._errorMessage = hasCachedSnapshot ? null : message;
        this._cachedFailureMessage = hasCachedSnapshot ? message : null;
    }

    async _publishUsageFailure(error, options, ownsResult) {
        const { cancellable, credentials } = options;
        await this._readAccount(cancellable, { canApply: ownsResult }).catch(() => {});
        if (!ownsResult() || !hasSameCodexAccount(credentials, this._accountCredentials)) return;
        this._lastUsageCredentials = credentials;
        this._usageUnauthorized = isCodexError(error) && error.kind === "unauthorized";
        let hasCachedSnapshot = Boolean(this._snapshot);
        if (!hasCachedSnapshot) {
            const cached = await this._readUsageCache(options);
            if (!ownsResult()) return;
            if (cached) {
                // The startup cache may have supplied a snapshot while the fallback was reading.
                if (this._snapshot) hasCachedSnapshot = true;
                else {
                    hasCachedSnapshot = await this._hydrateUsageSnapshot(
                        cached,
                        options,
                        ownsResult,
                    );
                    if (!ownsResult() || this._snapshot !== cached) return;
                }
            }
        }
        this._setUsageFailure(formatRefreshFailure(error), hasCachedSnapshot);
        this._emitChange();
    }

    async _loadCachedSnapshot() {
        const cancellable = this._lifecycleCancellable;
        const { owner, isCurrent } = this._usageRequest(cancellable);
        const canLoad = () => isCurrent() && !this._snapshot && !this._errorMessage;
        if (!canLoad()) return;
        try {
            const credentials = await this._readAccount(cancellable, { owner, canApply: canLoad });
            if (!canLoad() || !hasSameCodexAccount(credentials, this._accountCredentials)) return;
            const { ownsResult } = this._usageResultOwner(credentials, isCurrent);
            const options = { cancellable, credentials };
            const snapshot = await this._readUsageCache(options);
            if (!snapshot || !canLoad() || !ownsResult()) return;
            const validated = await this._hydrateUsageSnapshot(snapshot, options, ownsResult);
            if (validated && ownsResult() && this._snapshot === snapshot) this._emitChange();
        } catch (error) {
            if (isCurrent() && !isCancellationError(error) && !isCodexError(error))
                this._logFailure("Startup cache load failed");
        }
    }

    async _readUsageCache(options) {
        try {
            return await this._usageService.readCachedSnapshot(options);
        } catch (error) {
            if (!isCancellationError(error) && !isCodexError(error))
                this._logFailure("Usage cache read failed");
            return null;
        }
    }

    async _hydrateUsageSnapshot(snapshot, { cancellable, credentials }, ownsResult) {
        if (!ownsResult()) return false;
        this._snapshot = snapshot;
        const ownsSnapshot = () => ownsResult() && this._snapshot === snapshot;
        try {
            await this._loadHistory(cancellable, credentials, ownsSnapshot);
            await this._loadPrediction(snapshot, cancellable, credentials, ownsSnapshot);
            if (!ownsSnapshot()) return false;
            const current = await this._readAccount(cancellable, { canApply: ownsSnapshot });
            return ownsSnapshot() && hasSameCodexAccount(credentials, current);
        } catch (error) {
            if (ownsSnapshot() && !isCancellationError(error) && !isCodexError(error))
                this._logFailure("Usage snapshot hydration failed");
            return false;
        }
    }

    async _loadPrediction(snapshot, cancellable, credentials, ownsSnapshot) {
        if (!ownsSnapshot()) return;
        try {
            cancellable?.set_error_if_cancelled();
            const prediction = await this._usageService.predict(snapshot, {
                cancellable,
                credentials,
            });
            cancellable?.set_error_if_cancelled();
            if (ownsSnapshot()) this._prediction = prediction;
        } catch (error) {
            if (isCancellationError(error)) throw error;
            if (ownsSnapshot()) this._prediction = null;
        }
    }

    async _loadHistory(cancellable, credentials, ownsSnapshot) {
        if (!ownsSnapshot()) return;
        try {
            cancellable?.set_error_if_cancelled();
            const history = await this._usageService.readHistory({ cancellable, credentials });
            cancellable?.set_error_if_cancelled();
            if (ownsSnapshot()) this._history = history;
        } catch (error) {
            if (isCancellationError(error)) throw error;
            if (ownsSnapshot()) this._history = [];
        }
    }

    _queueUsageAlert(state, level, message) {
        // A reservation prevents duplicate banners while Shell queues the first one.
        const pending = Symbol(level);
        state[level] = pending;
        const settle = (shown) => {
            if (state[level] === pending) state[level] = shown;
        };
        try {
            this._notify(message, settle);
        } catch (_error) {
            settle(false);
            this._logFailure("Unable to submit usage notification");
        }
    }

    _notifyUsage(snapshot) {
        // The first observation records existing usage without alerting. Later
        // observations can alert on changes, without repeating alerts on re-login.
        const baseline = !this._usageNotificationState?.baselineObserved;
        if (this._usageNotificationState) this._usageNotificationState.baselineObserved = true;
        if (!this._usageNotifications || this._lifecycleCancellable.is_cancelled()) return;
        const now = Date.now() / 1000;
        const activeQuotas = snapshot.quotas.filter((quota) => (quota.resetAt ?? Infinity) > now);
        // The API repeats its account-wide flag on every window, even an expired one.
        const accountExhausted = snapshot.quotas.some((quota) => quota.limitReached);
        const needsAccountAlert =
            accountExhausted && !activeQuotas.some((quota) => quota.usedPercent >= 100);
        const states = this._usageNotificationStates;
        if (accountExhausted && !states.has(ACCOUNT_EXHAUSTION)) {
            states.set(ACCOUNT_EXHAUSTION, { exhausted: false, windows: new Set() });
        } else if (!accountExhausted) {
            states.delete(ACCOUNT_EXHAUSTION);
        }
        const accountState = states.get(ACCOUNT_EXHAUSTION);

        for (const quota of activeQuotas) {
            const remaining = Math.max(0, 100 - quota.usedPercent);
            const exhausted = remaining === 0;
            const id = quota.notificationId ?? quota.id;
            let state = states.get(id);

            // Ignore one-second API deadline jitter when identifying a new cycle.
            if (
                !state ||
                (state.resetAt !== (quota.resetAt ?? null) &&
                    (state.resetAt === null ||
                        quota.resetAt == null ||
                        Math.abs(state.resetAt - quota.resetAt) > 1)) ||
                (state.exhausted && !exhausted) ||
                (quota.usedPercent === 0 && state.usedPercent > 0)
            ) {
                state = {
                    resetAt: quota.resetAt ?? null,
                    warned: false,
                    exhausted: false,
                    observedExhausted: state?.observedExhausted,
                    observedResetAt: state?.observedResetAt,
                    resetAlert: state?.resetAlert,
                };
                states.set(id, state);
            }
            state.usedPercent = quota.usedPercent;

            if (exhausted) {
                if (!state.exhausted) {
                    if (baseline) state.exhausted = true;
                    else {
                        this._queueUsageAlert(
                            state,
                            "exhausted",
                            format(
                                _("%s usage window exhausted."),
                                getDistinctUsageQuotaLabel(quota, snapshot.quotas),
                            ),
                        );
                    }
                }
                accountState?.windows.add(state);
            } else if (
                !needsAccountAlert &&
                !state.warned &&
                remaining <= this._usageNotificationThreshold
            ) {
                if (baseline) state.warned = true;
                else {
                    this._queueUsageAlert(
                        state,
                        "warned",
                        format(
                            _("%s usage window is running low: %s left."),
                            getDistinctUsageQuotaLabel(quota, snapshot.quotas),
                            `${Number(remaining.toFixed(1)).toLocaleString()}%`,
                        ),
                    );
                }
            }
        }
        // A queued alert can outlive its window. Only fall back if every delivery failed.
        for (const window of accountState?.windows ?? []) {
            if (window.exhausted === true) accountState.exhausted = true;
            if (typeof window.exhausted === "boolean") accountState.windows.delete(window);
        }
        if (needsAccountAlert && !accountState.exhausted && !accountState.windows.size) {
            if (baseline) accountState.exhausted = true;
            else {
                this._queueUsageAlert(
                    accountState,
                    "exhausted",
                    _("Codex account usage limit reached."),
                );
            }
        }
        if (this._redeemingBankedReset) {
            // Preserve order and observation times if redemption later fails.
            this._deferredUsageResets.push({ snapshot, observedAt: now });
        } else {
            this._notifyUsageResets(snapshot, now);
        }
    }

    _notifyUsageResets(snapshot, observedAt) {
        if (!this._usageNotifications || this._lifecycleCancellable.is_cancelled()) return;
        const now = Date.now() / 1000;
        for (const quota of snapshot.quotas) {
            if ((quota.resetAt ?? Infinity) <= observedAt) continue;
            const state = this._usageNotificationStates.get(quota.notificationId ?? quota.id);
            if (!state) continue;
            const exhausted = quota.usedPercent >= 100;
            if (exhausted) {
                state.resetAlert = null;
            } else if (
                state.observedExhausted &&
                Number.isFinite(state.observedResetAt) &&
                state.observedResetAt <= observedAt &&
                quota.resetAt > now &&
                quota.resetAt > state.observedResetAt
            ) {
                // Late acknowledgments must only settle the reset they belong to.
                state.resetAlert = {
                    message: format(
                        _("%s usage window reset."),
                        getDistinctUsageQuotaLabel(quota, snapshot.quotas),
                    ),
                    shown: false,
                    expiresAt: quota.resetAt,
                };
            }
            state.observedExhausted = exhausted;
            state.observedResetAt = quota.resetAt ?? null;
            const alert = state.resetAlert;
            if (alert && alert.expiresAt <= now) state.resetAlert = null;
            else if (alert?.shown === false && (quota.resetAt ?? Infinity) > now)
                this._queueUsageAlert(alert, "shown", alert.message);
        }
    }

    _usageNeedsBankedReset(snapshot) {
        if (!this._autoApplyBankedResetOnUsage || this._snapshot !== snapshot) return false;
        const now = Date.now() / 1000;
        return snapshot.quotas.some((quota) => {
            if (!(100 - quota.usedPercent < 2 && (quota.resetAt ?? Infinity) > now)) return false;
            const skipMinutes = getBankedResetSkipMinutes(quota, this._bankedResetSkipMinutes);
            const duration = quota.limitWindowSeconds;
            if (duration > 0 && skipMinutes * 60 >= duration) return false;
            return getImminentResetSeconds(quota, now, skipMinutes) === null;
        });
    }

    _canStartAutoApply() {
        return (
            !this._lifecycleCancellable.is_cancelled() &&
            !this._redeemingBankedReset &&
            !this._autoApplyBankedResetCancellable
        );
    }

    async _refreshBankedResetsForAutoApply(
        usageSnapshot = null,
        { usageRefresh = null, checkExpiry = true } = {},
    ) {
        if (this._lifecycleCancellable.is_cancelled()) return;
        if (this._redeemingBankedReset && !(usageSnapshot && this._autoApplyBankedResetCancellable))
            return;
        const usageCredentials = usageSnapshot ? this._accountCredentials : null;
        if (usageSnapshot) {
            if (!usageCredentials || !this._usageNeedsBankedReset(usageSnapshot)) return;
            // An active check can use a newer observation up to dispatch, never retry after it.
            this._pendingUsageReset = { snapshot: usageSnapshot, credentials: usageCredentials };
        } else if (checkExpiry) {
            this._pendingExpiryCheck = true;
        }
        if (this._autoApplyBankedResetCancellable) return;
        const cancellable = new Gio.Cancellable();
        this._autoApplyBankedResetCancellable = cancellable;
        let interruptedBeforeRedemption = false;
        try {
            const inventoryRefresh = this.refreshBankedResets({
                expectedCredentials: usageCredentials,
            });
            // Only a cycle that requested both reads waits for usage before choosing a credit.
            const [inventory, usageResult] = await Promise.allSettled([
                inventoryRefresh,
                usageRefresh,
            ]);
            if (usageResult.status === "rejected" && !isCancellationError(usageResult.reason))
                this._logFailure("Usage refresh for auto-apply failed");
            if (inventory.status === "rejected") throw inventory.reason;
            const response = inventory.value;
            // A usage failure does not invalidate an independent expiry check.
            const usage = usageResult.status === "fulfilled" ? usageResult.value : null;
            if (usage && this._usageNeedsBankedReset(usage) && this._accountCredentials) {
                this._pendingUsageReset = {
                    snapshot: usage,
                    credentials: this._accountCredentials,
                };
            }
            interruptedBeforeRedemption = cancellable.is_cancelled();
            if (!this._pendingExpiryCheck && !this._pendingUsageReset) return;
            if (!response || response !== this._bankedResetSnapshot || interruptedBeforeRedemption)
                return;
            const credentials = this._bankedResetCredentials;
            if (this._bankedResetConsumeFor(credentials)?.pending.size) return;
            const recheck = this._bankedResetRecheckFor(credentials);
            if (recheck) {
                // An unconfirmed consume can have succeeded. Do not act on pre-consume data.
                if (!recheck.usageFresh) {
                    await this._refreshPromise;
                    if (!recheck.usageFresh && !cancellable.is_cancelled())
                        await this.refreshUsage({ expectedCredentials: credentials });
                }
                interruptedBeforeRedemption = cancellable.is_cancelled();
                if (
                    interruptedBeforeRedemption ||
                    response !== this._bankedResetSnapshot ||
                    !hasSameCodexAccount(credentials, this._accountCredentials) ||
                    !this._clearBankedResetRecheck(credentials, recheck)
                )
                    return;
            }
            const redemption = this._autoRedeemBankedReset(
                response.credits,
                credentials,
                cancellable,
                usageCredentials,
            );
            if (redemption) await redemption;
        } finally {
            const pending = this._pendingUsageReset;
            this._pendingExpiryCheck = false;
            this._pendingUsageReset = null;
            this._autoApplyBankedResetCancellable = null;
            // A fresh observation can arrive after a different account's check was interrupted.
            if (
                interruptedBeforeRedemption &&
                hasSameCodexAccount(pending?.credentials, this._accountCredentials)
            ) {
                await this._refreshBankedResetsForAutoApply(pending.snapshot);
            }
            if (this._backgroundStarted && this._expiryDeadline <= GLib.get_monotonic_time())
                this._runBackgroundRefresh();
        }
    }

    _autoRedeemBankedReset(credits, credentials, cancellable, usageCredentials = null) {
        if (
            this._lifecycleCancellable.is_cancelled() ||
            cancellable.is_cancelled() ||
            this._preparingBankedReset ||
            this._bankedResetPreparation ||
            this._redeemingBankedReset ||
            !hasSameCodexAccount(credentials, this._accountCredentials) ||
            (usageCredentials && !hasSameCodexAccount(usageCredentials, credentials))
        )
            return;
        const usageEligible = () => {
            const pending = this._pendingUsageReset;
            return (
                hasSameCodexAccount(pending?.credentials, credentials) &&
                this._usageNeedsBankedReset(pending.snapshot)
            );
        };
        const now = Date.now();
        const expiring = this._autoApplyBankedReset
            ? selectCreditExpiringWithin(credits, now, AUTO_APPLY_BANKED_RESET_WINDOW_MS)
            : null;
        const credit =
            expiring ??
            (usageEligible()
                ? selectCreditToRedeem(
                      credits.filter((candidate) => {
                          const expiresAt = Date.parse(candidate.expires_at ?? "");
                          return !Number.isFinite(expiresAt) || expiresAt > now;
                      }),
                  )
                : null);
        if (!credit) return;
        const message = expiring
            ? _("Expiring banked Codex reset redeemed automatically.")
            : _("Banked Codex reset redeemed automatically near a usage limit.");
        return this._redeemBankedReset(credit.id, credentials, {
            cancellable,
            message,
            isEligible: () => {
                if (this._bankedResetConsumeFor(credentials)) return false;
                const currentCredit = this._bankedResetSnapshot?.credits.find(
                    (candidate) => candidate.id === credit.id && candidate.status === "available",
                );
                if (!currentCredit) return false;
                const now = Date.now();
                if (expiring) {
                    return (
                        this._autoApplyBankedReset &&
                        selectCreditExpiringWithin(
                            [currentCredit],
                            now,
                            AUTO_APPLY_BANKED_RESET_WINDOW_MS,
                        ) !== null
                    );
                }
                const expiresAt = Date.parse(currentCredit.expires_at ?? "");
                return usageEligible() && (!Number.isFinite(expiresAt) || expiresAt > now);
            },
        });
    }

    _emitChange() {
        this.onChange?.(this.state);
    }
}

function emptyBankedResetRecheck() {
    return { inventoryFresh: false, usageFresh: false };
}

function formatBankedResetPreparationFailure(error) {
    if (isCodexError(error)) return error.message;
    return _("Unable to load banked Codex reset details. Try again later.");
}

function formatBankedResetFailure(error) {
    if (isCodexError(error)) return error.message;
    const message =
        error instanceof Error && error.message ? error.message : _("Unknown banked reset failure");
    return format(_("Banked Codex reset redemption failed: %s"), message);
}
