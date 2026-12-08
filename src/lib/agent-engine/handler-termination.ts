export interface AgentHandlerTerminationRequest {
  attemptId: string;
  taskId: string;
  stepId: string;
  toolId: string;
  toolVersion: string;
  inputFingerprint: string;
  processInstanceId: string;
}

export interface AgentHandlerTerminationProof extends AgentHandlerTerminationRequest {
  authorityId: string;
  authorityVersion: string;
  outcome: "fenced";
  fenceId: string;
}

export interface AgentHandlerTerminationAuthorityIdentity {
  id: string;
  version: string;
}

export interface AgentHandlerTerminationAuthority extends AgentHandlerTerminationAuthorityIdentity {
  /**
   * Must establish an attempt-specific fence that prevents any future side effect,
   * not merely report process exit or elapsed time.
   */
  fence(request: AgentHandlerTerminationRequest): Promise<unknown>;
}

export function validateHandlerTerminationProof(
  authority: AgentHandlerTerminationAuthority,
  request: AgentHandlerTerminationRequest,
  response: unknown,
): AgentHandlerTerminationProof | undefined {
  if (
    typeof authority.id !== "string" ||
    !authority.id.trim() ||
    typeof authority.version !== "string" ||
    !authority.version.trim() ||
    typeof authority.fence !== "function" ||
    !response ||
    typeof response !== "object" ||
    Array.isArray(response)
  ) {
    return undefined;
  }
  try {
    if (Object.getPrototypeOf(response) !== Object.prototype) return undefined;
    const descriptors = Object.getOwnPropertyDescriptors(response);
    if (
      Reflect.ownKeys(response).some((key) => typeof key !== "string") ||
      Object.values(descriptors).some((descriptor) => !("value" in descriptor))
    ) {
      return undefined;
    }
    const value = Object.fromEntries(
      Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]),
    ) as Record<string, unknown>;
    const expected = {
      authorityId: authority.id,
      authorityVersion: authority.version,
      outcome: "fenced",
      ...request,
    };
    const expectedKeys = [...Object.keys(expected), "fenceId"];
    if (
      Object.keys(value).length !== expectedKeys.length ||
      Object.keys(value).some((key) => !expectedKeys.includes(key)) ||
      Object.entries(expected).some(([key, item]) => value[key] !== item) ||
      typeof value.fenceId !== "string" ||
      !value.fenceId.trim()
    ) {
      return undefined;
    }
    return value as unknown as AgentHandlerTerminationProof;
  } catch {
    return undefined;
  }
}
