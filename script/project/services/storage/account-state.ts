import { enhancementIdentityFingerprint, existingEnhancementIdentity } from "../enhanced-account";
import type { AccountBinding, AppState, PendingEnhancementUnsubscribe, Shipment } from "../../models";
import { loadBindingBackup, saveBindingBackup } from "../binding-backup";
import { SCRIPT_BINDING_SOURCE } from "../script-source";
import { sha256Hex } from "../scripting-data";
import { stableJson } from "./envelope";

export function phone(value: unknown): string {
  const digits = String(value || "").replace(/\D/g, "");
  return /^1[3-9]\d{9}$/.test(digits) ? digits : "";
}

export function uniqueBindings(values: readonly AccountBinding[]): AccountBinding[] {
  const result = new Map<string, AccountBinding>();
  for (const value of values) {
    const normalizedPhone = phone(value?.phone);
    if (!normalizedPhone || value?.source !== SCRIPT_BINDING_SOURCE) continue;
    result.set(normalizedPhone, {
      source: SCRIPT_BINDING_SOURCE,
      phone: normalizedPhone,
      boundAtMs:
        typeof value.boundAtMs === "number" && Number.isFinite(value.boundAtMs)
          ? value.boundAtMs
          : 0,
      ...(value.enhancedMode === true ? { enhancedMode: true as const,
        enhancedAtMs: Number.isFinite(value.enhancedAtMs) ? value.enhancedAtMs : value.boundAtMs,
        ...(typeof value.enhancedIdentityFingerprint === "string" && /^[a-f0-9]{64}$/.test(value.enhancedIdentityFingerprint)
          ? { enhancedIdentityFingerprint: value.enhancedIdentityFingerprint } : {}) } : {}),
    });
  }
  return [...result.values()];
}

export function normalizeEnhancementUnsubscribes(values: readonly PendingEnhancementUnsubscribe[] = []): PendingEnhancementUnsubscribe[] {
  const entries = new Map<string, PendingEnhancementUnsubscribe>();
  for (const value of Array.isArray(values) ? values : []) {
    if (!value || !/^[a-f0-9]{64}$/.test(value.id) || phone(value.phone) !== value.phone ||
        !Number.isFinite(value.boundAtMs) || value.boundAtMs < 0 ||
        !Number.isFinite(value.enhancedAtMs) || value.enhancedAtMs < 0 ||
        !Number.isFinite(value.createdAtMs) || value.createdAtMs <= 0 ||
        (value.identityFingerprint !== "" && !/^[a-f0-9]{64}$/.test(value.identityFingerprint))) continue;
    entries.set(value.id, { id: value.id, phone: value.phone, boundAtMs: value.boundAtMs,
      enhancedAtMs: value.enhancedAtMs, identityFingerprint: value.identityFingerprint, createdAtMs: value.createdAtMs });
  }
  return [...entries.values()];
}

export function mirrorBindingBackup(state: AppState): boolean {
  const backup = loadBindingBackup();
  if (
    backup &&
    stableJson(uniqueBindings(backup.bindings)) ===
      stableJson(uniqueBindings(state.bindings))
  ) return true;
  try {
    saveBindingBackup(state.activeSource, state.bindings);
    return true;
  } catch {
    /* the durable state remains authoritative; a later load retries the mirror */
    return false;
  }
}

export function restoreInitialBindingBackup(state: AppState): AppState {
  const backup = loadBindingBackup();
  if (!backup) return state;
  return {
    ...state,
    activeSource: SCRIPT_BINDING_SOURCE,
    bindings: uniqueBindings(backup.bindings),
  };
}

type LegacyBindingRecovery = {
  state: AppState;
  durable: boolean;
};

export function restoreLegacyBindingBackup(state: AppState): LegacyBindingRecovery {
  const backup = loadBindingBackup();
  const bindings = uniqueBindings([
    ...(backup?.bindings || []),
    ...state.bindings,
  ]);
  if (!backup || stableJson(bindings) !== stableJson(backup.bindings)) {
    try {
      saveBindingBackup(SCRIPT_BINDING_SOURCE, bindings);
    } catch {
      return {
        state: {
          ...state,
          activeSource: SCRIPT_BINDING_SOURCE,
          bindings,
        },
        durable: false,
      };
    }
  }
  return {
    state: {
      ...state,
      activeSource: SCRIPT_BINDING_SOURCE,
      bindings,
    },
    durable: true,
  };
}

export function reconcileCainiaoShipmentEnhancement(
  shipment: Shipment,
  bindings: readonly AccountBinding[],
): Shipment {
  const identity = shipment.identity;
  if (identity.manuallyAdded || identity.accountOrder || identity.bindingSource !== SCRIPT_BINDING_SOURCE ||
      String(identity.sourceProvider || "").trim().toLowerCase() !== "cainiao") {
    return shipment;
  }
  const observation = shipment.automaticOwnership?.observations.find(value =>
    value.identity.id === identity.id && value.source === SCRIPT_BINDING_SOURCE &&
    (!identity.phone || value.identity.phone === identity.phone));
  const sourceBindings = bindings.filter(binding => binding.source === SCRIPT_BINDING_SOURCE);
  const explicitPhone = phone(identity.phone || shipment.accountRecord?.phone || "");
  const tail = String(identity.phoneTail || "").replace(/\D/g, "");
  const tailMatches = tail ? sourceBindings.filter(binding => binding.phone.endsWith(tail)) : [];
  const ownerPhone = explicitPhone ||
    (tailMatches.length === 1 ? tailMatches[0].phone : (!tail && sourceBindings.length === 1 ? sourceBindings[0].phone : ""));
  const matched = observation?.bindingValid === false
    ? undefined
    : sourceBindings.find(binding => binding.phone === ownerPhone && binding.enhancedMode === true);
  let active = Boolean(matched);
  if (matched?.enhancedIdentityFingerprint) {
    try {
      const localIdentity = existingEnhancementIdentity();
      active = Boolean(localIdentity && enhancementIdentityFingerprint(localIdentity) === matched.enhancedIdentityFingerprint);
    } catch {
      active = true;
    }
  }
  if (active === Boolean(identity.enhancedMode)) return shipment;
  const nextIdentity = (value: Shipment["identity"]): Shipment["identity"] => {
    if (active) return value.enhancedMode ? value : { ...value, enhancedMode: true };
    if (!value.enhancedMode) return value;
    const { enhancedMode: _removed, ...rest } = value;
    return rest;
  };
  return {
    ...shipment,
    identity: nextIdentity(identity),
    ...(shipment.automaticOwnership ? {
      automaticOwnership: {
        ...shipment.automaticOwnership,
        observations: shipment.automaticOwnership.observations.map(item =>
          item.identity.id === identity.id && (!identity.phone || item.identity.phone === identity.phone)
            ? { ...item, identity: nextIdentity(item.identity) }
            : item),
      },
    } : {}),
  };
}

export function privateHash(value: string): string {
  return sha256Hex(String(value || ""));
}
