# Security Policy

## What counts as a vulnerability

A connector holds two sets of credentials — the source's and a Nacre service
account key — and reads other people's documents. So, first and foremost:

1. A credential reaches a log line, `/status`, `/metrics`, an error message or
   the index: a source password, a connection string's userinfo, a service
   account key, a Google service account's private key.
2. A document is sent to a layer its mapping does not name.
3. A document reaches the index that the source does not hold or the mapping
   excluded, or document contents reach logs or metrics.
4. A sweep that did not finish removes documents — the incomplete listing
   rule, which is a data-loss property rather than a sync detail.
5. Source input that makes the connector reach somewhere it was not configured
   to: a path outside the repository or bucket, a request to another host.

A flaw in the index itself — who can read what once a document is there —
belongs to the [core's policy](https://github.com/nacre-work/nacre/security/policy).
Report it there; if you are not sure which side it is on, report it here and
it will be moved.

## Reporting

**Do not open a public issue.** Use
[GitHub Security Advisories](https://github.com/nacre-work/connectors/security/advisories/new)
or email security@nacre.work.

Where possible, include the connector and its image tag, the core version, the
configuration with every secret removed, a minimal reproduction, and your
assessment of the impact.

## What we commit to

| Stage | Target |
|---|---|
| Acknowledgment | 3 business days |
| Initial assessment | 10 business days |
| Fix for a critical issue | 30 days from confirmation |
| Public disclosure | after the fix ships, coordinated with you |

We credit reporters in the advisory unless you'd rather we didn't. There is
no bug bounty at this time.

## Supported versions

Every connector is released at one version, and the project is pre-1.0.
Security fixes ship for the latest `0.x` release; a deployment on an older one
upgrades forward to receive them.
