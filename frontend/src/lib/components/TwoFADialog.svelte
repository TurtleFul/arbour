<script lang="ts">
    import { onMount } from "svelte";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import Confirm from "./Confirm.svelte";
    import { modal } from "#lib/attachments/modal";
    import type { SocketRes } from "#lib/types";
    import QRCode from "qrcode";

    let { open = $bindable(false) }: { open?: boolean } = $props();

    let currentPassword = $state("");
    let processing = $state(false);
    let uri = $state<string | null>(null);
    let tokenValid = $state(false);
    let tokenError = $state(false);
    let twoFAStatus = $state<boolean | null>(null);
    let token = $state("");
    let showURI = $state(false);
    let qrDataUrl = $state("");

    let confirmEnableOpen = $state(false);
    let confirmDisableOpen = $state(false);

    $effect(() => {
        if (!uri) {
            return;
        }
        void (async () => {
            try {
                qrDataUrl = await QRCode.toDataURL(uri, {
                    color: { light: "#ffffffff" },
                    width: 210,
                });
            } catch (e) {
                console.error("Failed to render 2FA QR code", e);
            }
        })();
    });

    onMount(() => {
        getStatus();
    });

    function resetState() {
        currentPassword = "";
        uri = null;
        token = "";
        tokenValid = false;
        tokenError = false;
        showURI = false;
        qrDataUrl = "";
    }

    function close() {
        open = false;
        resetState();
    }

    function getStatus() {
        socketStore.getSocket().emit("twoFAStatus", (res: SocketRes) => {
            if (res.ok) {
                twoFAStatus = res.status as boolean | null;
            } else {
                socketStore.toastRes(res);
            }
        });
    }

    function prepare2FA() {
        processing = true;
        socketStore.getSocket().emit("prepare2FA", currentPassword, (res: SocketRes) => {
            processing = false;
            if (res.ok) {
                uri = res.uri as string | null;
            } else {
                socketStore.toastRes(res);
            }
        });
    }

    function verifyToken() {
        tokenError = false;
        socketStore.getSocket().emit("verifyToken", token, currentPassword, (res: SocketRes) => {
            if (res.ok) {
                tokenValid = Boolean(res.valid);
                tokenError = !tokenValid;
            } else {
                tokenValid = false;
                socketStore.toastRes(res);
            }
        });
    }

    function save2FA() {
        processing = true;
        socketStore.getSocket().emit("save2FA", currentPassword, (res: SocketRes) => {
            processing = false;
            if (res.ok) {
                socketStore.toastRes(res);
                getStatus();
                currentPassword = "";
                close();
            } else {
                socketStore.toastRes(res);
            }
        });
    }

    function disable2FA() {
        processing = true;
        socketStore.getSocket().emit("disable2FA", currentPassword, (res: SocketRes) => {
            processing = false;
            if (res.ok) {
                socketStore.toastRes(res);
                getStatus();
                currentPassword = "";
                close();
            } else {
                socketStore.toastRes(res);
            }
        });
    }
</script>

<dialog
    {@attach modal(open)}
    onclose={close}
    onclick={(e) => {
        if (e.target === e.currentTarget) {
            close();
        }
    }}
>
    <div class="modal-content">
        <div class="modal-header">
            <h5 class="modal-title">
                {$t("Setup 2FA")}
                {#if twoFAStatus === true}
                    <span class="badge bg-primary ms-2">{$t("Active")}</span>
                {:else if twoFAStatus === false}
                    <span class="badge bg-secondary ms-2">{$t("Inactive")}</span>
                {/if}
            </h5>
            <button class="btn-close" onclick={close} disabled={processing} aria-label="Close"
            ></button>
        </div>

        <div class="modal-body">
            {#if uri && twoFAStatus === false}
                <div class="qr-wrap text-center">
                    {#if qrDataUrl}
                        <img src={qrDataUrl} alt="QR Code" width="210" height="210" />
                    {/if}
                    {#if !showURI}
                        <div>
                            <button
                                type="button"
                                class="btn btn-sm btn-outline-primary mt-2"
                                onclick={() => (showURI = true)}
                            >
                                {$t("Show URI")}
                            </button>
                        </div>
                    {/if}
                </div>
                {#if showURI}
                    <p class="text-break mt-2">{uri}</p>
                {/if}

                <form
                    class="mt-3"
                    onsubmit={(e) => {
                        e.preventDefault();
                        verifyToken();
                    }}
                >
                    <label for="twofa-token" class="form-label">{$t("twoFAVerifyLabel")}</label>
                    <div class="input-group">
                        <input
                            id="twofa-token"
                            class="form-control"
                            bind:value={token}
                            type="text"
                            maxlength="6"
                            autocomplete="one-time-code"
                            oninput={() => {
                                tokenError = false;
                            }}
                        />
                        <button type="submit" class="btn btn-outline-primary" disabled={processing}>
                            {$t("Verify Token")}
                        </button>
                    </div>
                    {#if tokenValid}
                        <p class="text-primary mt-2 mb-0">{$t("tokenValidSettingsMsg")}</p>
                    {:else if tokenError}
                        <p class="text-danger mt-2 mb-0" role="alert">
                            Invalid verification token. Please try again.
                        </p>
                    {/if}
                </form>
            {:else}
                <form
                    onsubmit={(e) => {
                        e.preventDefault();
                        if (twoFAStatus === false) {
                            prepare2FA();
                        } else if (twoFAStatus === true) {
                            confirmDisableOpen = true;
                        }
                    }}
                >
                    <div>
                        <label for="twofa-pass" class="form-label">{$t("Current Password")}</label>
                        <input
                            id="twofa-pass"
                            class="form-control"
                            bind:value={currentPassword}
                            type="password"
                            autocomplete="current-password"
                            required
                        />
                    </div>

                    {#if twoFAStatus === false}
                        <button type="submit" class="btn btn-primary mt-3" disabled={processing}>
                            {$t("Enable 2FA")}
                        </button>
                    {/if}

                    {#if twoFAStatus === true}
                        <button type="submit" class="btn btn-danger mt-3" disabled={processing}>
                            {$t("Disable 2FA")}
                        </button>
                    {/if}
                </form>
            {/if}
        </div>

        {#if uri && twoFAStatus === false}
            <div class="modal-footer">
                <button
                    type="button"
                    class="btn btn-primary"
                    disabled={processing || !tokenValid}
                    onclick={() => (confirmEnableOpen = true)}
                >
                    {$t("Save")}
                </button>
            </div>
        {/if}
    </div>
</dialog>

<Confirm
    bind:open={confirmEnableOpen}
    btnStyle="btn-primary"
    yesText={$t("Yes")}
    noText={$t("No")}
    onyes={save2FA}
>
    {$t("confirmEnableTwoFAMsg")}
</Confirm>

<Confirm
    bind:open={confirmDisableOpen}
    btnStyle="btn-danger"
    yesText={$t("Yes")}
    noText={$t("No")}
    onyes={disable2FA}
>
    {$t("confirmDisableTwoFAMsg")}
</Confirm>

<style>
    dialog {
        max-width: 480px;
        width: calc(100% - 2rem);
    }
    .modal-title {
        display: flex;
        align-items: center;
    }
</style>
