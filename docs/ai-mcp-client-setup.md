# Elettro AI Gateway: AI Client Setup (development)

> **October 13 Step 9 update:** Begin with the **read-only, separately scoped** Claude Code and Claude.ai credentials in [Step 9 setup instructions](./STEP9-READONLY-MCP-CONNECTIONS.md). The broader write-enabled client example later in this document is **not approved for initial provisioning**. ChatGPT's credential and OAuth setup remain separate. No external MCP clients have been verified connected yet.

## Purpose and rollout status

One operational contract for **ChatGPT, Claude and the dashboard**. Each AI client runs the same brand-scoped MCP tools implemented by Elettro, backed by one Dropbox filesystem and one asset registry.

- Server implementation: `apps/web/app/api/mcp/route.ts`.
- Provider-neutral executor: `apps/web/lib/ai-gateway.ts`.
- Tool manifest: `apps/web/lib/ai-mcp-tools.ts`.
- Credential validator: `apps/web/lib/ai-mcp-auth.ts`.
- MCP endpoint: `https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp`.

**State:** Code exists on `develop`. Not authenticated/configured with ChatGPT or Claude yet, and deployment/runtime acceptance checks have not been completed. **Shared Stock Gallery features are paused.** The MCP manifest is brand-only. The dashboard continues unchanged.

## Authentication for development

The MCP endpoint does not accept a dashboard browser cookie. It requires a per-assistant bearer token whose SHA-256 hash is stored server-side. No real token is checked into GitHub. The endpoint fails closed until credentials are provisioned.

Store an AWS Systems Manager **SecureString** parameter named:

`/amplify/d2k28tehm1a8zw/develop-branch-b11b55647b/ELETTRO_AI_MCP_CLIENTS_JSON`

An environment variable `ELETTRO_AI_MCP_CLIENTS_JSON` is also supported. Store only token hashes, not plaintext tokens:

```json
{
  "clients": [
    {
      "id": "claude_code",
      "tokenSha256": "REPLACE_WITH_FIRST_64_HEX_SHA256",
      "brandSlugs": ["stashbox", "elettro"],
      "permissions": ["assets:read", "folders:read"],
      "enabled": true
    },
    {
      "id": "claude_web",
      "tokenSha256": "REPLACE_WITH_SECOND_64_HEX_SHA256",
      "brandSlugs": ["stashbox", "elettro"],
      "permissions": ["assets:read", "folders:read"],
      "enabled": true
    }
  ]
}
```

For initial setup, use the [Windows DPAPI-protected Step 9 generator](../scripts/step9-readonly-clients.ps1), which creates a separate token for each Claude client and saves only token hashes in the SSM JSON. The one-off command below is a fallback for technical operators, not the recommended guided setup.

```bash
node -e 'const c=require("node:crypto");const token=c.randomBytes(32).toString("base64url"); console.log("SAVE TOKEN PRIVATELY:",token); console.log("STORE ONLY SHA256:",c.createHash("sha256").update(token).digest("hex"));'
```

Store the token itself only in the appropriate assistant's protected connector settings. When a client is revoked, disable or remove its entry and rotate its secret. AWS IAM must allow the Amplify server to read this specific parameter. Do not change the existing Cognito owner-session secret.

**Connector compatibility:** This bearer-token transport enables clients that support custom authorization headers (for example, a suitable MCP client configuration). Some ChatGPT connector flows require OAuth rather than manual bearer headers. Build and test a proper OAuth 2.1 / PKCE authorization integration before claiming ChatGPT is connected. Do not send private API credentials in chat messages.

## Supported operations

- `elettro_search_assets`: find assets in an authorized brand.
- `elettro_get_asset`: retrieve metadata for a single brand asset.
- `elettro_verify_brand_asset`: verify that a registered brand asset still points to its Dropbox file (read-only).
- `elettro_check_brand_file`: inspect whether a Dropbox file is already registered without writing or resetting status.
- `elettro_update_asset_metadata`: update existing asset tags, descriptions and metadata; requires explicit approval.
- `elettro_batch_update_metadata`: enrich up to 25 different existing brand assets with individual tags, titles and creative notes in one request; reports partial failures per asset. Requires confirmation.
- `elettro_register_brand_asset`: register an **already uploaded** Dropbox file, approved at once (2026-12-10); never publishes it.
- `elettro_scan_brand_folder` (2026-12-10): list the **files** in one brand folder (optionally its sub-folders) with each file's Dropbox ID, size, content hash and registry status, and which files in the listing hold identical content. Read-only; needs `assets:read`. Up to 100 files per call (`offset` for more).
- `elettro_register_brand_files` (2026-12-10): register up to 25 files that are already in the brand's Dropbox folder in one approved request, each with its own metadata. Needs `assets:register`. Each file goes through the same single-file registration (server-resolved Dropbox ID, database uniqueness index), new assets are `approved` and planner-ready at once (Dean 2026-12-10: whoever registers a file gives the final approval; before that they were `needs_review`), an already registered file keeps its ID and metadata and only gains the requested tags and empty fields, and every result is read back by Dropbox ID. It stops starting new files after 20 s and reports the rest as `not_attempted`; sending them again is safe. Never approves, schedules or publishes.
- `elettro_move_brand_file` (2026-12-10, phase 2): move ONE file into an existing folder of the same brand, optionally renamed (extension must stay). Needs `folders:write`; offered to ChatGPT and Claude (the folder moves stay Claude-only). Never overwrites: a taken name becomes the next free `_vNN` (`_v01` → `_v02`), a trailing ` (1)` copy mark is dropped, and an identical file (same Dropbox content hash) already in the folder stops the move. Dropbox `move_v2` by file ID with `autorename:false`, so the file ID stays the same; a registered asset then gets its new path through the dev-api action `relink-moved-dropbox-file` (approval, tags and metadata untouched). If that update fails the move still stands and the next Dropbox sync fixes the path. Shared libraries are excluded.
- **Same-content check** (2026-12-10, phase 2): registration (single and batch) looks up the file's Dropbox content hash across ALL registered Dropbox assets (any brand, retired included; `GET /assets?contentHash=`) and refuses a file whose identical bytes are already registered under another file ID (409, names the existing asset). `allowSameContent:true` (per file in the batch) registers an intended copy. `elettro_check_brand_file` and `elettro_scan_brand_folder` report `sameContentRegistered` and `contentCheck`. A backend without the lookup answers `contentCheck:"unavailable"` and does not block registration. Alternate video versions are different bytes, so they are not affected.
- `elettro_list_brand_folders`: browse a brand's directory tree.
- `elettro_create_brand_folder`: create directories within a brand after explicit approval.

All of these can be used with equal scopes by both assistants; any difference comes from the provider's connector capabilities or available uploaded files.

**Not yet included:** moving registered files with database-path reconciliation; automatic file-byte upload through the MCP endpoint; shared Stock registration; public publishing tools; persistent per-operation database audit history.

ChatGPT already has an independently connected Dropbox workflow for uploading a conversation file. The AI Gateway can then register that Dropbox file; the two connections are not yet fully coordinated. Metadata enrichment can be done individually or in batches after the files are registered.

## Protocol smoke test

Once a distinct provider token is provisioned:

```bash
curl -i "https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp" \
  -H "Authorization: Bearer YOUR_PRIVATE_PROVIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verification","version":"1"}}}'
```

Then test the read-only tools:

```bash
curl -i "https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp" \
  -H "Authorization: Bearer YOUR_PRIVATE_PROVIDER_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

Do not place real credentials in command histories, pastebins, tickets, or screenshots.

## Acceptance checklist

1. CI builds web app and passes provider-parity tests on `develop`.
2. MCP requests without credentials fail; wrong token or other brand fails.
3. ChatGPT and Claude credentials reveal identical tools when assigned identical grants.
4. Read-only clients cannot use write actions; stock paths cannot be used through the brand-only tools.
5. Existing asset search, read and metadata editing match the dashboard and respect its brand scope.
6. Register a test Dropbox image in **raw** mode, repeat registration and verify idempotency, confirm not in publishable pool.
7. Verify no changes to Stashbox/Elettro folders from connector setup.
8. Add OAuth connector compatibility and independently connect/test **both** clients before marking live.

## Future phases

- Shared asset move + registry path reconciliation by immutable Dropbox ID, with rollback strategy.
- Direct assistant file upload and post-upload registration; reuse the successful dashboard preflight/dedupe approach.
- Durable audit records identifying assistant/client ID, brand, asset, operation, time, before and after values.
- OAuth authorization, consent and role controls.
- After ordinary brand content is operational, resume shared Stock Gallery intelligence (currently paused).

### Registration protection

The gateway now performs an identity preflight by Dropbox file ID/path. Exact existing registrations are reused without another Raw ingestion call, preserving their current Ready/Approved status. Ambiguous same-name matches fail closed for review. These behaviors have code coverage, but a real second-registration test with a disposable brand file is still pending. Step 5 of the AI Gateway Lab is read-only and safe to run first.

## ChatGPT browser OAuth discovery compatibility (DEV only)

Amazon Cognito's user-pool OpenID Connect metadata currently omits
`code_challenge_methods_supported`, even when the public Cognito app client
supports S256 PKCE. ChatGPT's MCP validation requires explicit S256 discovery.

The Elettro web app offers a small discovery facade. It does **not** exchange
tokens, issue credentials, change the Cognito app client, or modify the DEV
Lambda, Dropbox, or asset registry:

- `/.well-known/oauth-protected-resource` advertises the web origin as the OAuth authorization server while keeping the resource `/api/mcp`.
- `/.well-known/oauth-authorization-server` advertises the web origin as its issuer, `S256` PKCE, and the existing Cognito `/oauth2/authorize` and `/oauth2/token` endpoints. Cognito performs the actual authorization-code exchange.
- The dedicated public Cognito client's callback must match the **current** ChatGPT custom server form, exactly.
- Do not advertise `authorization_response_iss_parameter_supported: true` because Cognito does not emit a matching facade issuer in authorization callbacks. ChatGPT must use its callback-specific redirect.
- The MCP resource server continues validating the **real Cognito JWT issuer** (`cfg.issuer`), Cognito client ID, the exact MCP `aud`, expiry, read scope, token signature, and the verified owner via Cognito UserInfo. Do **not** relax these checks.
- The initial discovery advertises **read** scope only. Do not enable write scopes until a real owner-authenticated read test succeeds and token claims are confirmed.

After deploying a reviewed web-only change, verify these public endpoints in a browser:
`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`.
Both must return HTTP 200 with the same declared authorization-server issuer;
the second must include `"code_challenge_methods_supported":["S256"]`.

In ChatGPT's **Add custom MCP server** browser form, use **User-Defined OAuth
Client** and the dedicated public Cognito client ID. Keep the client secret
empty and the token endpoint authentication method as `none` for a verified
public client. Check `elettro-mcp/read`, with `openid` and `email` base
scopes. Disable the optional ChatGPT **OIDC enabled** checkbox for this
metadata-only OAuth facade: Cognito ID tokens name the real Cognito issuer,
not the facade issuer. The EPE backend still verifies the owner's email against
the genuine Cognito UserInfo endpoint. Do not enter fake DCR or CIMD URLs.

**Acceptance:** Browser-created plugin links via Cognito, authenticates its
`initialize` / `tools/list` calls, and reads one registered asset. Failure
to connect means further debugging is required. Do not infer success from
metadata-only HTTP 200. Before enabling approved writes, test token audience
and scopes in the Cognito app client. Do not publish files during this test.


## ChatGPT Cognito resource-bound scopes (October 14)

ChatGPT includes RFC 8707 `resource` with the full MCP URL. Amazon Cognito
rejects a custom scope whose resource-server identifier differs from that URL.
The old `elettro-mcp/read` belongs to the legacy `elettro-mcp` resource
server. Preserve it for legacy clients; do not request it for ChatGPT.

The new Cognito resource server identifier must be exactly
`https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp`.
Give this server `read` and `write` scopes, which Cognito renders as:

- `https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp/read`
- `https://develop.d2k28tehm1a8zw.amplifyapp.com/api/mcp/write`

In Cognito User Pool > Applications > App clients, select the dedicated
**public ChatGPT OAuth client** (the one whose client ID is registered in
`chatgptOauth.clientId`). Open **Login pages > Edit** and add the new
`.../api/mcp/read` custom scope to its allowed OAuth scopes. Preserve the
`openid` and `email` scopes, Authorization code grant and existing exact
ChatGPT callback URL. The user must never create a client secret for this
public PKCE client. **Do not enable the new write scope for the first test.**

After the approved web-only deployment, verify public protected-resource and
authorization-server discovery both report the **new URL-prefixed read
scope**, and the authorization server still advertises S256. In ChatGPT's
custom MCP server settings, change the old default scope to the new full
`.../api/mcp/read` scope; set base scopes to `openid`, `email`.
Keep OIDC toggle off for the discovery facade. Retry OAuth sign-in and
verify a read-only EPE asset lookup before allowing any write scope.

The backend continues rejecting tokens without an exact Cognito JWT issuer,
owner email, registered public client ID, MCP audience and new read scope.
The `.../api/mcp/write` scope is recognized by the code but grants nothing
until a Cognito client explicitly allows it and ChatGPT requests it.
No Lambda, Dropbox or asset registry code is changed.
