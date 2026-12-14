import { withSharedFileTransaction } from "../shared-file-transaction";
import type {
  AccountBinding,
  AppState,
  BindingSource,
  PendingEnhancementUnsubscribe,
  Shipment,
} from "../../models";
import { invalidateAutomaticOwner } from "../shipment-policy";
import { EXPRESS_POLICY } from "../../contracts/express-policy.generated";
import { SCRIPT_BINDING_SOURCE, requireScriptSource } from "../script-source";
import { phone, mirrorBindingBackup, privateHash } from "./account-state";
import { loadState, saveState } from "./transaction";
import type { StateSaveOptions } from "./signing";

export function acknowledgeEnhancementUnsubscribe(id: string, now = Date.now()): AppState {
  return withSharedFileTransaction(() => {
    const state = loadState(now);
    if (!state.pendingEnhancementUnsubscribes?.some(item => item.id === id)) return state;
    return saveState(state, now, { acknowledgedEnhancementUnsubscribeId: id }, state);
  });
}

export function bindingsForSource(
  state: AppState,
  bindingSource: BindingSource = SCRIPT_BINDING_SOURCE,
): AccountBinding[] {
  requireScriptSource(bindingSource);
  return state.bindings.filter((binding) => binding.source === bindingSource);
}

export function addBinding(
  bindingSource: BindingSource,
  phoneNumber: string,
  now = Date.now(),
): AppState {
  return withSharedFileTransaction(() => {
    requireScriptSource(bindingSource);
    const state = loadState(now);
    const normalizedPhone = phone(phoneNumber);
    if (!normalizedPhone) throw new Error("请输入正确的手机号");
    const existing = bindingsForSource(state, bindingSource);
    if (
      !existing.some((binding) => binding.phone === normalizedPhone) &&
      existing.length >= EXPRESS_POLICY.sources.maxBindingsPerSource
    ) {
      throw new Error(`最多可绑定 ${EXPRESS_POLICY.sources.maxBindingsPerSource} 个手机号`);
    }
    return saveBindingTransition(
      state,
      {
        ...state,
        activeSource: bindingSource,
        bindings: [
          ...state.bindings.filter(
            (binding) =>
              binding.source !== bindingSource || binding.phone !== normalizedPhone,
          ),
          { ...existing.find(binding => binding.phone === normalizedPhone),
            source: bindingSource, phone: normalizedPhone, boundAtMs: now },
        ],
      },
      now,
    );
  });
}

export function enableBindingEnhancement(phoneNumber: string, expectedBoundAtMs: number, now = Date.now(),
  identityFingerprint?: string): AppState {
  if (identityFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(identityFingerprint)) {
    throw new Error("增强模式身份校验失败，请重新验证绑定该手机号");
  }
  return withSharedFileTransaction(() => {
    const state = loadState(now), normalizedPhone = phone(phoneNumber);
    const sourceBindings = state.bindings.filter(binding => binding.source === SCRIPT_BINDING_SOURCE);
    const current = sourceBindings.find(binding => binding.phone === normalizedPhone);
    if (!current || current.boundAtMs !== expectedBoundAtMs) throw new Error("手机号绑定已变更，请稍后重试");
    const mark = (identity: Shipment["identity"]): Shipment["identity"] => {
      const provider = String(identity.sourceProvider || "").trim().toLowerCase();
      const matchesPhone = identity.phone === normalizedPhone ||
        (!identity.phone && sourceBindings.length === 1 && current.phone === normalizedPhone);
      const eligible = identity.bindingSource === SCRIPT_BINDING_SOURCE && !identity.manuallyAdded && matchesPhone &&
        ((identity.accountOrder && provider === "jingdong") || (!identity.accountOrder && provider === "cainiao"));
      return eligible ? { ...identity, enhancedMode: true } : identity;
    };
    return saveBindingTransition(state, { ...state, bindings: state.bindings.map(binding =>
      binding === current ? { ...binding, enhancedMode: true, enhancedAtMs: now,
        enhancedIdentityFingerprint: identityFingerprint } : binding),
      shipments: state.shipments.map(shipment => ({ ...shipment, identity: mark(shipment.identity),
        ...(shipment.automaticOwnership ? { automaticOwnership: { ...shipment.automaticOwnership,
          observations: shipment.automaticOwnership.observations.map(observation =>
            ({ ...observation, identity: mark(observation.identity) })) } } : {}) })) }, now);
  });
}

function saveBindingTransition(
  previous: AppState,
  candidate: AppState,
  now: number,
  options: StateSaveOptions = {},
): AppState {
  const saved = saveState(candidate, now, options, previous);
  mirrorBindingBackup(saved);
  return saved;
}

export function removeBinding(
  bindingSource: BindingSource,
  phoneNumber: string,
  now = Date.now(),
  expectedBinding?: AccountBinding,
  pendingUnsubscribe?: { identityFingerprint: string },
): AppState {
  return withSharedFileTransaction(() => {
    requireScriptSource(bindingSource);
    const state = loadState(now);
    const normalizedPhone = phone(phoneNumber);
    const sourceBindings = bindingsForSource(state, bindingSource);
    if (expectedBinding && !sourceBindings.some(binding =>
      binding.phone === normalizedPhone && binding.boundAtMs === expectedBinding.boundAtMs &&
      binding.enhancedMode === expectedBinding.enhancedMode && binding.enhancedAtMs === expectedBinding.enhancedAtMs &&
      binding.enhancedIdentityFingerprint === expectedBinding.enhancedIdentityFingerprint)) {
      throw new Error("手机号绑定已变更，请稍后重试");
    }
    const suffix = normalizedPhone.slice(-4);
    const currentBinding = sourceBindings.find(binding => binding.phone === normalizedPhone);
    const enhancementUnsubscribe: PendingEnhancementUnsubscribe | undefined = pendingUnsubscribe && currentBinding?.enhancedMode ? {
      id: privateHash(JSON.stringify([normalizedPhone, currentBinding.boundAtMs, currentBinding.enhancedAtMs || 0,
        pendingUnsubscribe.identityFingerprint])),
      phone: normalizedPhone, boundAtMs: currentBinding.boundAtMs,
      enhancedAtMs: currentBinding.enhancedAtMs || 0, identityFingerprint: pendingUnsubscribe.identityFingerprint, createdAtMs: now,
    } : undefined;
    const uniquelyMatchesTail = (tail: string): boolean =>
      Boolean(tail) &&
      tail === suffix &&
      sourceBindings.filter((binding) => binding.phone.endsWith(tail)).length === 1;
    const matching = state.shipments.filter((shipment) => {
      if (shipment.identity.bindingSource !== bindingSource) return false;
      const ownerPhone = phone(shipment.identity.phone || "");
      if (ownerPhone) return ownerPhone === normalizedPhone;
      const tail = shipment.identity.phoneTail || "";
      if (uniquelyMatchesTail(tail)) return true;
      return !shipment.identity.manuallyAdded && sourceBindings.length === 1;
  });
  const matchingIds = new Set(matching.map((shipment) => shipment.identity.id));
  const bindingIdentity = `phone:${normalizedPhone}`;
  const tailBindingIdentity = `tail:${suffix}`;
  return saveBindingTransition(
    state,
    {
      ...state,
      bindings: state.bindings.filter(
        (binding) =>
          binding.source !== bindingSource || binding.phone !== normalizedPhone,
      ),
      pendingQueries: state.pendingQueries.filter(
        (pending) =>
          pending.source !== bindingSource ||
          !uniquelyMatchesTail(pending.phoneTail),
      ),
      shipments: state.shipments.map((shipment) => {
        if (shipment.identity.manuallyAdded) return shipment;
        const matchingObservation = shipment.automaticOwnership?.observations
          .find((observation) =>
            observation.source === bindingSource &&
            (
              observation.bindingIdentity === bindingIdentity ||
              (
                uniquelyMatchesTail(suffix) &&
                observation.bindingIdentity === tailBindingIdentity
              )
            ) &&
            observation.bindingValid !== false
          );
        if (!matchingIds.has(shipment.identity.id) && !matchingObservation) {
          return shipment;
        }
        const hasBindingEvidence = Boolean(
          phone(shipment.identity.phone || "") ||
          uniquelyMatchesTail(shipment.identity.phoneTail || ""),
        );
        return invalidateAutomaticOwner(
          shipment,
          bindingSource,
          now,
          matchingObservation?.bindingIdentity ||
            (hasBindingEvidence ? normalizedPhone : ""),
        );
      }),
    },
    now,
    { enhancementUnsubscribe, forceSidecarPrune: true },
  );
  });
}
