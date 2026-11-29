# Security policy

## Supported versions

Security fixes go into the [latest release](https://github.com/5arpy/Lastshot/releases/latest). Please check that the problem still happens there before reporting it.

## Reporting a vulnerability

Please don't report security problems in a public issue. Report them privately instead:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability** (or go straight to [the private report form](https://github.com/5arpy/Lastshot/security/advisories/new)).

Only the maintainers can see what you send there.

Please include:

- your Lastshot version (**Settings › App** shows it) and Windows version
- what the problem is, and what someone could do with it
- steps to reproduce it, or a small proof of concept
- anything else that helps: screenshots, error messages, a suggested fix

Examples of what we want to hear about:

- Lastshot sending anything off the PC without the user turning it on
- Lastshot reading or writing files outside what the user chose
- a file, a web page or another program getting Lastshot to run code or open things it shouldn't
- the update check being pointed at the wrong download page

Already known and documented: the installer is not code-signed, so Windows shows a "Windows protected your PC" warning (see the [README](README.md#download-and-install)).

## What happens next

We answer as soon as we can. Lastshot is a small project, so please be patient. We'll confirm the problem, work on a fix, and let you know when it's released. If you'd like, we'll credit you in the advisory and the changelog. Please give us a reasonable amount of time to release a fix before you talk about it publicly.
