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

function notificationAccountIdentity(credentials) {
    if (!credentials) return null;
    if (credentials.accountFingerprint) return `account:${credentials.accountFingerprint}`;
    return `token:${GLib.compute_checksum_for_string(
        GLib.ChecksumType.SHA256,
        JSON.stringify([credentials.accessToken, credentials.accountId]),
        -1,
    )}`;
}

function queueUsageAlert(notify, state, level, message) {
    // A reservation prevents duplicate banners while Shell queues the first one.
    const pending = Symbol(level);
    state[level] = pending;
    const settle = (shown) => {
        if (state[level] === pending) state[level] = shown;
    };
    try {
        notify(message, settle);
    } catch (error) {
        settle(false);
        throw error;
    }
}

export class CodexMonitor {
    onChange = null;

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
        this._connectSettings();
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
                    .finally(() => this._refreshUsageAfterCredentialsChange())
                    .catch(() => {});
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
        this._settings.disconnect(this._autoApplyChangedId);
        this._settings.disconnect(this._autoApplyUsageChangedId);

        this._settings.disconnect(this._bankedResetSkipMinutesChangedId);
        this._settings.disconnect(this._refreshIntervalChangedId);
        this._settings.disconnect(this._usageNotificationsChangedId);
        this._settings.disconnect(this._usageNotificationThresholdChangedId);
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
            void this._refreshInBackground(usageDue, expiryDue, cache).catch((error) => {
                if (!this._lifecycleCancellable.is_cancelled())
                    console.error("Background refresh failed", error);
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
        if (this._autoApplyBankedResetOnUsage && this._canStartAutoApply()) {
            await Promise.allSettled([
                this._refreshBankedResetsForAutoApply(null, {
                    usageRefresh: this._refreshUsage(),
                    checkExpiry: false,
                }),
            ]);
        } else {
            await Promise.allSettled([this.refreshUsage(), this.refreshBankedResets()]);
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
        const pending = this._bankedResetRefresh;
        if (pending) {
            if (!forMenu) pending.force = true;
            const response = await pending.promise;
            const wanted = expectedCredentials ?? this._accountCredentials;
            if (!hasSameCodexAccount(wanted, this._accountCredentials)) return null;
            if (pending.credentials && !hasSameCodexAccount(wanted, pending.credentials)) {
                return await this.refreshBankedResets({ forMenu, expectedCredentials });
            }
            return response;
        }
        const cancellable = new Gio.Cancellable();
        const request = { cancellable, credentials: null, force: !forMenu, promise: null };
        this._bankedResetRefresh = request;
        // Assign before notifying listeners so reentrant refreshes share this request too.
        request.promise = Promise.resolve().then(async () => {
            let changed = false;
            try {
                const credentials = await this._readAccount(cancellable);
                request.credentials = expectedCredentials ?? credentials;
                if (
                    !hasSameCodexAccount(credentials, this._accountCredentials) ||
                    (expectedCredentials && !hasSameCodexAccount(expectedCredentials, credentials))
                ) {
                    return null;
                }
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
                if (!hasSameCodexAccount(credentials, this._accountCredentials)) return null;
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
                if (!isCancellationError(error) && !this._lifecycleCancellable.is_cancelled()) {
                    await this._readAccount(cancellable).catch(() => {});
                    if (
                        !cancellable.is_cancelled() &&
                        (!request.credentials ||
                            hasSameCodexAccount(request.credentials, this._accountCredentials))
                    ) {
                        this._bankedResetError = formatBankedResetPreparationFailure(error);
                        changed = true;
                    }
                }
                return null;
            } finally {
                this._bankedResetRefresh = null;
                this._bankedResetLoading = false;
                if (changed && !this._lifecycleCancellable.is_cancelled()) this._emitChange();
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
        this._redeemingBankedReset = true;
        this._redeemBankedResetCancellable = consumeCancellable;
        this._emitChange();
        try {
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
            if (
                this._lifecycleCancellable.is_cancelled() ||
                consumeCancellable.is_cancelled() ||
                (!consume && (!failure || automatic?.cancellable.is_cancelled()))
            )
                return;
            if (!failure && hasSameCodexAccount(credentials, this._accountCredentials)) {
                this._invalidateBankedResetInventory();
            }
            const current = await this._readAccount(consumeCancellable).catch(() => null);
            if (consumeCancellable.is_cancelled() || this._lifecycleCancellable.is_cancelled())
                return;
            const sameAccount =
                hasSameCodexAccount(current, credentials) &&
                hasSameCodexAccount(this._accountCredentials, credentials);
            if (failure) {
                if (consume && !sameAccount) return;
                if (!isCancellationError(failure)) {
                    if (automatic)
                        console.warn("Unable to auto-redeem Codex banked reset", failure);
                    else this._notify(formatBankedResetFailure(failure));
                }
                if (sameAccount && (ambiguous || unavailable)) {
                    const pending = this._bankedResetRefresh;
                    this._invalidateBankedResetInventory();
                    if (unavailable) {
                        await pending?.promise;
                        if (!consumeCancellable.is_cancelled()) {
                            await this.refreshBankedResets({ expectedCredentials: credentials });
                        }
                    }
                }
                return;
            }
            if (!sameAccount) return;
            this._usageResetGeneration++;
            this._deferredUsageResets = [];
            // Banked resets reset usage limits without identifying affected windows.
            for (const state of this._usageNotificationStates.values()) {
                state.observedExhausted = false;
            }
            this._notify(automatic?.message ?? _("Banked Codex reset redeemed."));
            // Older requests must finish before the post-redemption refreshes start.
            await Promise.all([this._refreshPromise, this._bankedResetRefresh?.promise]);
            if (
                consumeCancellable.is_cancelled() ||
                !hasSameCodexAccount(credentials, this._accountCredentials)
            )
                return;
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
            if (this._lifecycleCancellable.is_cancelled()) return;
            this._redeemingBankedReset = false;
            const deferredResets = this._deferredUsageResets;
            this._deferredUsageResets = [];
            for (const { snapshot, observedAt } of deferredResets) {
                this._notifyUsageResets(snapshot, observedAt);
            }
            this._emitChange();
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
            .catch((error) => {
                if (!this._lifecycleCancellable.is_cancelled())
                    console.error("Banked reset inventory recovery failed", error);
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

    async _readAccount(cancellable) {
        const sequence = ++this._accountReadSequence;
        let credentials = null;
        let errorMessage = null;
        let cancelled = false;
        try {
            credentials = await getCodexCredentials(cancellable, this._credentialsPath);
            return credentials;
        } catch (error) {
            cancelled = isCancellationError(error);
            if (!cancelled) errorMessage = formatRefreshFailure(error);
            throw error;
        } finally {
            if (
                !cancelled &&
                !cancellable?.is_cancelled() &&
                !this._lifecycleCancellable.is_cancelled() &&
                sequence > this._accountAppliedSequence
            ) {
                this._accountAppliedSequence = sequence;
                this._setAccount(credentials, errorMessage);
            }
        }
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

    _setAccount(credentials, errorMessage = null) {
        const previous = this._usageNotificationState.identity;
        const identity = notificationAccountIdentity(credentials);
        const changed = previous && previous !== identity;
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
        if (this._bankedResetPreparation) this._bankedResetPreparation.accountChanged = true;
        this._autoApplyBankedResetCancellable?.cancel();
        this._withdrawUsageAlerts();
        this._usageNotificationStates.clear();
        this._deferredUsageResets = [];
        this._recoverBankedResetInventory(credentials);
        this._emitChange();
    }

    _connectSettings() {
        this._usageNotificationsChangedId = this._settings.connect(
            `changed::${SETTINGS_USAGE_NOTIFICATIONS}`,
            () => {
                this._usageNotifications = this._settings.get_boolean(SETTINGS_USAGE_NOTIFICATIONS);
                this._usageNotificationStates.clear();
                this._deferredUsageResets = [];
            },
        );
        this._usageNotificationThresholdChangedId = this._settings.connect(
            `changed::${SETTINGS_USAGE_NOTIFICATION_THRESHOLD}`,
            () => {
                this._usageNotificationThreshold = this._settings.get_uint(
                    SETTINGS_USAGE_NOTIFICATION_THRESHOLD,
                );
            },
        );
        this._autoApplyChangedId = this._settings.connect(
            `changed::${SETTINGS_AUTO_APPLY_BANKED_RESET}`,
            () => {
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
            },
        );
        this._autoApplyUsageChangedId = this._settings.connect(
            `changed::${SETTINGS_AUTO_APPLY_BANKED_RESET_ON_USAGE}`,
            () => {
                this._autoApplyBankedResetOnUsage = readSettings(
                    this._settings,
                ).autoApplyBankedResetOnUsage;
                if (!this._autoApplyBankedReset) this._autoApplyBankedResetCancellable?.cancel();
            },
        );
        this._bankedResetSkipMinutesChangedId = this._settings.connect(
            `changed::${SETTINGS_BANKED_RESET_SKIP_MINUTES}`,
            () => {
                this._bankedResetSkipMinutes = readBankedResetSkipMinutes(this._settings);
            },
        );
        this._refreshIntervalChangedId = this._settings.connect(
            `changed::${SETTINGS_BACKGROUND_REFRESH_INTERVAL_MINUTES}`,
            () => {
                this._usageIntervalSeconds = getBackgroundRefreshIntervalSeconds(this._settings);
                if (!this._usageScheduleStarted) return;
                this._setNextUsageRefresh(GLib.get_monotonic_time());
                this._runBackgroundRefresh();
            },
        );
    }

    async _refreshUsageOnce(cancellable = this._lifecycleCancellable, expectedCredentials = null) {
        const resetGeneration = this._usageResetGeneration;
        let credentials = null;
        try {
            if (this._lifecycleCancellable.is_cancelled()) return;
            credentials = await this._readAccount(cancellable);
            cancellable.set_error_if_cancelled();
            if (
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
                this._errorMessage = null;
                this._cachedFailureMessage = null;
                this._emitChange();
            }
            const recheck = this._bankedResetRecheckFor(credentials);
            const snapshot = await this._usageService.refresh({ cancellable, credentials });
            if (this._lifecycleCancellable.is_cancelled()) return;
            cancellable.set_error_if_cancelled();
            if (!hasSameCodexAccount(credentials, this._accountCredentials)) return;
            this._snapshot = snapshot;
            await this._loadHistory(cancellable, credentials);
            cancellable.set_error_if_cancelled();
            if (
                this._lifecycleCancellable.is_cancelled() ||
                !hasSameCodexAccount(credentials, this._accountCredentials)
            )
                return;
            this._errorMessage = null;
            this._cachedFailureMessage = null;
            await this._loadPrediction(this._snapshot, cancellable, credentials);
            await this._readAccount(cancellable);
            cancellable?.set_error_if_cancelled();
            if (!hasSameCodexAccount(credentials, this._accountCredentials)) return;
            if (recheck) recheck.usageFresh = true;
            // Pre-redemption results must not send alerts or change their tracking state.
            if (resetGeneration === this._usageResetGeneration) this._notifyUsage(snapshot);
            return snapshot;
        } catch (error) {
            if (
                cancellable.is_cancelled() ||
                this._lifecycleCancellable.is_cancelled() ||
                isCancellationError(error)
            )
                return;
            this._lastUsageCredentials = credentials;
            this._usageUnauthorized = isCodexError(error) && error.kind === "unauthorized";
            const failureMessage = formatRefreshFailure(error);
            await this._readAccount(cancellable).catch(() => {});
            if (
                this._lifecycleCancellable.is_cancelled() ||
                cancellable.is_cancelled() ||
                !hasSameCodexAccount(credentials, this._accountCredentials)
            )
                return;
            if (this._snapshot) {
                this._errorMessage = null;
                this._cachedFailureMessage = failureMessage;
            } else {
                const loadedCachedSnapshot =
                    !this._lifecycleCancellable.is_cancelled() &&
                    (await this._loadCachedSnapshotAfterFailure(cancellable));
                if (
                    this._lifecycleCancellable.is_cancelled() ||
                    cancellable.is_cancelled() ||
                    !hasSameCodexAccount(credentials, this._accountCredentials)
                )
                    return;
                if (loadedCachedSnapshot) {
                    this._errorMessage = null;
                    this._cachedFailureMessage = failureMessage;
                } else {
                    this._errorMessage = failureMessage;
                    this._cachedFailureMessage = null;
                }
            }
        } finally {
            if (!this._lifecycleCancellable.is_cancelled()) this._emitChange();
        }
    }

    async _loadCachedSnapshot() {
        const cancellable = this._lifecycleCancellable;
        if (this._lifecycleCancellable.is_cancelled() || this._snapshot || this._errorMessage)
            return;
        try {
            const credentials = await this._readAccount(cancellable);
            const snapshot = await this._usageService.readCachedSnapshot({
                cancellable,
                credentials,
            });
            if (
                this._lifecycleCancellable.is_cancelled() ||
                !hasSameCodexAccount(credentials, this._accountCredentials) ||
                !snapshot ||
                this._snapshot ||
                this._errorMessage
            )
                return;
            this._snapshot = snapshot;
            await this._loadHistory(cancellable, credentials);
            cancellable?.set_error_if_cancelled();
            await this._loadPrediction(snapshot, cancellable, credentials);
            await this._readAccount(cancellable);
            if (!this._lifecycleCancellable.is_cancelled()) this._emitChange();
        } catch (error) {}
    }

    async _loadCachedSnapshotAfterFailure(cancellable = this._lifecycleCancellable) {
        if (this._lifecycleCancellable.is_cancelled()) return false;
        try {
            const credentials = this._accountCredentials;
            if (!credentials) return false;
            const snapshot = await this._usageService.readCachedSnapshot({
                cancellable,
                credentials,
            });
            if (
                this._lifecycleCancellable.is_cancelled() ||
                !snapshot ||
                !hasSameCodexAccount(credentials, this._accountCredentials)
            )
                return false;
            if (this._snapshot) return true;
            this._snapshot = snapshot;
            await this._loadHistory(cancellable, credentials);
            cancellable?.set_error_if_cancelled();
            await this._loadPrediction(snapshot, cancellable, credentials);
            await this._readAccount(cancellable);
            return hasSameCodexAccount(credentials, this._accountCredentials);
        } catch (error) {
            return false;
        }
    }

    async _loadPrediction(snapshot, cancellable, credentials) {
        if (!hasSameCodexAccount(credentials, this._accountCredentials)) return;
        try {
            cancellable?.set_error_if_cancelled();
            const prediction = await this._usageService.predict(snapshot, {
                cancellable,
                credentials,
            });
            cancellable?.set_error_if_cancelled();
            if (hasSameCodexAccount(credentials, this._accountCredentials))
                this._prediction = prediction;
        } catch (error) {
            if (isCancellationError(error)) throw error;
            if (hasSameCodexAccount(credentials, this._accountCredentials)) this._prediction = null;
        }
    }

    async _loadHistory(cancellable, credentials) {
        try {
            cancellable?.set_error_if_cancelled();
            const history = await this._usageService.readHistory({ cancellable, credentials });
            cancellable?.set_error_if_cancelled();
            if (hasSameCodexAccount(credentials, this._accountCredentials)) this._history = history;
        } catch (error) {
            if (isCancellationError(error)) throw error;
            if (hasSameCodexAccount(credentials, this._accountCredentials)) this._history = [];
        }
    }

    _notifyUsage(snapshot) {
        // The first observation of a session records state without alerting: the
        // user was already notified before this session started, and a re-login
        // must not repeat alerts for a cycle that is still running.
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
                        queueUsageAlert(
                            this._notify,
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
                    queueUsageAlert(
                        this._notify,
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
                queueUsageAlert(
                    this._notify,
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
                };
            }
            state.observedExhausted = exhausted;
            state.observedResetAt = quota.resetAt ?? null;
            const alert = state.resetAlert;
            if (alert?.shown === false && (quota.resetAt ?? Infinity) > now)
                queueUsageAlert(this._notify, alert, "shown", alert.message);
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
            const [response, usage] = await Promise.all([
                inventoryRefresh,
                usageRefresh?.catch(() => null),
            ]);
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
