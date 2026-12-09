# Publish Your Own Agentic Workshop in 10 Minutes (Desk Kit Guide)

This guide walks through generating, testing, hosting, and verifying your own static Open Agentic Web workshop site from a single declarative JSON file using the **Workshop Desk Kit** ([generate_workshop.mjs](../tools/desk-kit/generate_workshop.mjs)) — with zero custom runtime edits and zero real machine, laser, or process recipes.

## Prerequisites

1. **Node.js 24+** (`node --version`) and **Git**.
2. Restore the pinned `cognizant-ai-labs/agentic-web` upstream directory (`vendor/agentic-web/`, commit `84e1350dca109f7d7da204ea9e4535e332b974ab`) if starting from a fresh clone:

   ```powershell
   $sha = '84e1350dca109f7d7da204ea9e4535e332b974ab'
   New-Item -ItemType Directory -Force -Path vendor/agentic-web | Out-Null
   curl.exe -sL "https://github.com/cognizant-ai-labs/agentic-web/archive/$sha.tar.gz" -o vendor/agentic-web.tar.gz
   tar.exe -xzf vendor/agentic-web.tar.gz --strip-components=1 -C vendor/agentic-web "agentic-web-$sha/LICENSE" "agentic-web-$sha/docs/worldwide_agentic_web_mvp_spec.md" "agentic-web-$sha/skills/agentify-website"
   Remove-Item vendor/agentic-web.tar.gz
   ```

## Step 1: Create Your Declarative Workshop JSON Config (~2 min)

Save a JSON config file (for example `tools/desk-kit/configs/my-workshop.json`) following this schema. Every `referencedRuleIds` entry must match an existing rule ID in [dfam-design-rules.json](../data/dfam-design-rules.json) (`generate_workshop.mjs` fails closed on unknown IDs or unresolved placeholders):

```json
{
  "schemaVersion": 1,
  "workshopId": "my-polymer-cell",
  "networkName": "my_workshop_assistant",
  "frontMan": "my_workshop_assistant",
  "syntheticProfileId": "SYNTHETIC_DEMO_200",
  "siteTitle": "Synthetic Rapid Polymer Workshop",
  "brand": "Synthetic Rapid Polymer Workshop Assistant",
  "eyebrow": "Open Agentic Web — Generated Workshop Origin (Peer)",
  "themePrimary": "#4f46e5",
  "headerBg": "#1e1b4b",
  "eyebrowColor": "#c7d2fe",
  "workshopUrl": "https://my-workshop.example.net/",
  "syntheticDisclaimer": "All envelope limits and quotes on this site are deterministic synthetic demo calculations based on true mesh volume, orientation, and support volume. Sourced DfAM guidelines come from open-access papers. No real machine, laser, or manufacturing process parameters are used.",
  "envelopeLimitMm": { "x": 200, "y": 200, "z": 200 },
  "minAxisMm": 2,
  "maxInputMm": 5000,
  "maxOverhangMm2": 50000000,
  "maxQuantity": 100,
  "volumeBoundToleranceCm3": 0.05,
  "minWallRuleId": "DFAM-FFF-WALL-MIN",
  "overhangRuleId": "DFAM-FFF-OVERHANG-45",
  "referencedRuleIds": [
    "DFAM-FFF-WALL-CONTOUR",
    "DFAM-FFF-WALL-MIN",
    "DFAM-FFF-OVERHANG-45",
    "DFAM-FFF-BRIDGE-SPAN",
    "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED"
  ],
  "materials": [
    {
      "id": "synthetic_rapid_polymer_demo",
      "name": "Synthetic Rapid Polymer (Demo)",
      "setupCents": 700,
      "rateCentsPerCm3": 26,
      "heightRateCentsPerMm": 5,
      "overhangRateCentsPerCm2": 7,
      "supportRateCentsPerCm3": 9,
      "baseLeadDays": 2
    }
  ],
  "notMeasuredNotes": {
    "envelopeFit": "Not measured: Clamp zones, warping, and enclosed powder/resin drainage are not checked.",
    "volumeAndOrientation": "Not measured: Infill density, tray nesting, and peel forces are not simulated.",
    "quote": "Not measured: Real machine parameters, finishing labor, queue load, taxes, and shipping are excluded."
  }
}
```

## Step 2: Generate the Static Agentic Workshop Bundle (~1 min)

Run `generate_workshop.mjs`, passing the **exact caller origin** (`https://design-studio.example.net` in production, or `http://127.0.0.1:8080` locally) that is authorized to invoke the read-only `MessageChannel` bridge:

```powershell
node tools/desk-kit/generate_workshop.mjs `
  --config tools/desk-kit/configs/my-workshop.json `
  --out dist-my-workshop `
  --caller-origin https://design-studio.example.net
```

What Desk Kit generates automatically:
- Unmodified 38-file `runtime/` copied byte-for-byte from `vendor/agentic-web/skills/agentify-website/runtime/`
- Static calculator UI (`index.html`, `styles.css`, `script.js`, `site.js`) + `data/dfam-design-rules.json`
- Read-only `bridge/action-bridge.html` & `bridge/bridge-actions.js` restricted to your `--caller-origin`
- Compiled `<networkName>.network.json`, `agent-manifest.json` (`peer_policy.mode: "closed"`), `.well-known/nsdeploy*.json`, `links.json`, `_headers`
- Auto-generated regression test (`tests/agentified.test.mjs`), checked by `build_network.mjs --check` (`0` errors, `0` warnings).

Verify the generated site's unit tests before publishing:

```powershell
node --test "dist-my-workshop/tests/*.test.mjs"
```

*(Note: remove the `tests/` folder before uploading static files to production, or use [build_deploy.mjs](../scripts/build_deploy.mjs) for the three main sites.)*

## Step 3: Optional Local Test on a Distinct Loopback Hostname (~2 min)

For local browser testing alongside Design Studio (`http://127.0.0.1:8080`), use `--caller-origin http://127.0.0.1:8080` and serve the workshop on a **different** loopback hostname (such as `localhost` or `[::1]`) so cookies in `runtime/byok.js` are never shared:

```powershell
node vendor/agentic-web/skills/agentify-website/scripts/serve_site.mjs dist-my-workshop --port 8084 --open-as localhost
```

## Step 4: Deploy to a Truly Separate HTTPS Origin (~3 min)

Every linked site in an Open Agentic Web network **must live on its own separate web origin** (`scheme + host + port`).

> [!IMPORTANT]
> **Two repositories under the same `github.io` account are NOT separate origins.**
> For example, `https://yourname.github.io/design-studio/` and `https://yourname.github.io/my-workshop/` share the identical browser origin `https://yourname.github.io`. Hosting both on path prefixes of one host breaks cross-origin CORS isolation, loopback/site BYOK cookie isolation, and `agent-manifest.json` root path resolution.
> Deploy each workshop on its **own distinct subdomain or static site project** (e.g., separate Cloudflare Pages / Netlify sites such as `design-studio.pages.dev` and `my-workshop.pages.dev`, or distinct custom domains), and keep `_headers` active so:
> - Public JSON/network files send `Access-Control-Allow-Origin: *`
> - `/runtime/sandbox-worker.js` sends `Content-Security-Policy: default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'`
> - `/bridge/action-bridge.html` is **not** blocked by `X-Frame-Options: DENY`.

## Step 5: Validate Live HTTPS Reachability with `check_partner.mjs` (~1 min)

Run the official skill validator against your live deployed workshop URL, passing Design Studio's origin as `--origin`:

```powershell
node vendor/agentic-web/skills/agentify-website/scripts/check_partner.mjs `
  https://my-workshop.example.net/my_workshop_assistant `
  --origin https://design-studio.example.net
```

This checks live CORS headers, `.network.json` validity, `links.json`, and `bridge/action-bridge.html` availability using the exact browser rules.

## Step 6: Connect to Design Studio (~1 min)

Add your verified workshop URL and origin to Design Studio's `allowed_peers` (`agent-manifest.json`), `tools` + `link_labels` (`design_studio_assistant.hocon`), and `partner-workshops.json`, rebuild Design Studio's `.network.json` (`build_network.mjs --check`), and confirm calls trigger a dedicated `<140`-character Consent Card and SHA-256 fingerprint record.
