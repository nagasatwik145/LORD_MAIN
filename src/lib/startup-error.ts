export interface StartupErrorDetails {
  diagnosticCode: string;
  userMessage: string;
  failureType: "api_base_missing" | "javascript_typeerror" | "network" | "unexpected";
  errorName: string;
  errorMessage: string;
  stack?: string;
}

export function getStartupErrorDetails(error: unknown): StartupErrorDetails {
  const displayError = error instanceof Error ? error : new Error(String(error));
  const errorName = displayError.name.slice(0, 80);
  const diagnosticCode = `STARTUP-${
    errorName
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 12) || "ERROR"
  }`;
  const missingApiBase = displayError.message.includes("VITE_API_BASE_URL");
  const isJavaScriptTypeError = displayError instanceof TypeError;
  const networkFailure =
    !isJavaScriptTypeError && /network|fetch|load failed|cors/i.test(displayError.message);
  const failureType = missingApiBase
    ? "api_base_missing"
    : isJavaScriptTypeError
      ? "javascript_typeerror"
      : networkFailure
        ? "network"
        : "unexpected";
  const userMessage = missingApiBase
    ? "This Android build is missing its secure server address. Reinstall an updated app build."
    : isJavaScriptTypeError
      ? "A client-side JavaScript error stopped this page from loading. Try again, or contact support with the diagnostic code below."
      : networkFailure
        ? "LORD AI could not connect to its server. Check your connection and try again."
        : "LORD AI hit an unexpected startup error. Try again, or contact support with the diagnostic code below.";

  return {
    diagnosticCode,
    userMessage,
    failureType,
    errorName,
    errorMessage: displayError.message,
    stack: displayError.stack,
  };
}
