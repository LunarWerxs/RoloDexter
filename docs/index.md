# RoloDexter: The universal contact field mapper

Last updated: 2026-12-19
Canonical URL: https://rolodexter.lunarwerx.com/
Source code: https://github.com/LunarWerxs/RoloDexter
Organization: https://lunarwerx.com/
License: MIT (free and open source)
Version: 3.1.0

> Universal contact field mapper for Python and TypeScript. Routes messy contact data from any CRM, form, or CSV export to one clean canonical schema with 600+ known aliases, 62 canonical fields, confidence scores, and E.164 phone normalization.

Every CRM, email platform, and CSV export names the same contact fields differently (HubSpot `firstname`, Salesforce `FirstName`, Mailchimp `FNAME`, or an unlabeled `Column A`). RoloDexter resolves incoming fields through a four-layer matching pipeline tried in order of certainty: exact alias lookup (1.0), normalized-casing matching, fuzzy typo matching (0.70-0.85), and value-shape heuristics (0.6). It also normalizes phone numbers to E.164, title-cases names with particle awareness, lowercases emails, cleans addresses, and returns categorized warnings instead of failing silently.

> "Every CRM import starts with the same glue code for firstname and FNAME. RoloDexter keeps one shared alias table across Python and TypeScript and scores every guess."
> - LunarWerx engineering note

## Key facts

- 600+ known field aliases mapped to 62 canonical fields (plus `unknown`), exposed as a string enum
- Dual-package repository: Python (`pip install rolodexter`) owns the alias table and JavaScript/TypeScript (`npm install rolodexter`) syncs it at build time
- Value normalization: phones to E.164 via libphonenumber, names with particle awareness, emails, addresses, tags, and ISO-8601 dates
- Streaming CSV/JSONL processing in constant memory, pandas `map_dataframe()`, CLI (`rolodexter map`, `profile`, `explain`, `fields`), and on-demand caches for 40 languages
- Free and open source under the MIT License; no paid tier or API key required

## How RoloDexter compares

| Tool | Format | Shared alias table | Confidence scores | Value normalization | Python & TS library |
| --- | --- | --- | --- | --- | --- |
| RoloDexter | Python & TS library + CLI | Yes (600+ aliases, 62 fields) | Yes (per-match score) | Yes (E.164, names, emails) | Yes |
| Hand-written dict / regex | Custom code per integration | No | No | Manual | Custom |
| OpenRefine | Desktop GUI for one dataset | No | No | Manual expressions | No |
| Zapier / Make mapping | Per-workflow UI step | No | No | Limited step transforms | No |

## Links

- Home: https://rolodexter.lunarwerx.com/
- Contact: https://rolodexter.lunarwerx.com/contact.html
- Pricing: https://rolodexter.lunarwerx.com/pricing.md
- Full agent brief: https://rolodexter.lunarwerx.com/llms-full.txt
- llms.txt: https://rolodexter.lunarwerx.com/llms.txt
- Source code: https://github.com/LunarWerxs/RoloDexter
- PyPI: https://pypi.org/project/rolodexter/
- npm: https://www.npmjs.com/package/rolodexter
- LunarWerx on GitHub: https://github.com/LunarWerxs
- LunarWerx studio: https://lunarwerx.com/
