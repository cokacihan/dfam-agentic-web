# Upstream Directory PR Entry Draft (`docs/agentic_websites.md`)

Use these draft rows when opening your pull request against `cognizant-ai-labs/agentic-web` in `docs/agentic_websites.md` **after** deploying the three static bundles to HTTPS origins and running `scripts/configure_deployment.mjs` + `check_partner.mjs`. Replace every `REPLACE_WITH_...` placeholder with your live URLs and DevPost team name.

```markdown
| URL | Name | Description | DevPost Team | Agent URL |
| --- | --- | --- | --- | --- |
| https://REPLACE_WITH_HTTPS_DESIGN_STUDIO_HOST/ | Synthetic STL Design Studio | Client-side Web Worker STL geometry inspection (watertightness, signed volume, BVH min wall thickness, 6-orientation overhangs, support volume, sourced open-access DfAM rules) that compares two linked synthetic workshops behind consent cards. | REPLACE_WITH_DEVPOST_TEAM_NAME | [Link](https://REPLACE_WITH_HTTPS_DESIGN_STUDIO_HOST/design_studio_assistant.network.json) |
| https://REPLACE_WITH_HTTPS_PRINT_WORKSHOP_HOST/ | Synthetic Additive Workshop | Static JSON-configured additive workshop evaluating synthetic 250x250x250 mm envelope fit, DFAM-FFF-WALL-MIN, and true-volume synthetic demo quotes over a read-only action bridge. | REPLACE_WITH_DEVPOST_TEAM_NAME | [Link](https://REPLACE_WITH_HTTPS_PRINT_WORKSHOP_HOST/print_workshop_assistant.network.json) |
| https://REPLACE_WITH_HTTPS_PRECISION_WORKSHOP_HOST/ | Synthetic Precision Workshop | Static Desk-Kit workshop evaluating synthetic 180x180x200 mm fine-feature envelope fit, DFAM-LPBF-WALL-HYBRID, and synthetic demo quotes over a read-only action bridge. | REPLACE_WITH_DEVPOST_TEAM_NAME | [Link](https://REPLACE_WITH_HTTPS_PRECISION_WORKSHOP_HOST/precision_workshop_assistant.network.json) |
```
