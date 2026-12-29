/**
 * Leaves out what only the action needs: the variables that request new OIDC tokens, and
 * the workflow's inputs, which hold its credentials.
 */
export function withoutActionSecrets(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const {
    ACTIONS_ID_TOKEN_REQUEST_URL: _url,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: _token,
    ALL_INPUTS: _inputs,
    INPUT_SETTINGS: _settings,
    ...rest
  } = env;
  return rest;
}
