# Security policy

Meterlock is a security tool, so a bug that hides an open route is a security bug. We want to hear
about it.

## How to report

Please report privately. Don't open a public issue for a security problem.

- Report through this repository's Security tab ("Report a vulnerability"), which uses GitHub private vulnerability
  reporting. See also [priberry.com/security](https://priberry.com/security/).

Please include what you ran (version, command, operating system), what happened, and what you expected. A small
made-up project that shows the problem helps most. Please don't send real customer data, real keys or someone
else's code.

## What's in scope

- **A false clear:** a route anyone can call that Meterlock lists as having every check, or doesn't list at all when
  its README says it should.
- **The middleware:** any way to spend past the limits, skip a check, forge a caller's address or user, or read
  another caller's counters.
- **Hostile projects:** a scanned folder that makes Meterlock run code, read files outside the folder, follow a
  symlink, hang or crash, or print a key.
- **The package and release:** anything that would let a published version differ from the source, or run code at
  install time.

## What's out of scope

- Open routes in apps that Meterlock finds. Please report those to the app's owner, not to us.
- The limits listed under "What it can't see" in the README. A missed shape is welcome as an ordinary issue.
- Reports from automated scanners with no working example.
- Social engineering, physical attacks, and denial of service against Priberry's websites.

## Response times (targets, not promises)

We are a small team, so these are targets:
- First reply within **3 business days**.
- An assessment (confirmed or not, and how serious) within **10 business days**.
- A fix or a documented workaround for a confirmed serious issue within **30 days**, sooner for a false clear.

We'll keep you posted, and credit you in the release notes if you'd like.

## Safe harbor

If you act in good faith under this policy, we won't pursue legal action against you, and we'll treat your
research as authorized. Good faith means:
- you test against your own projects, your own copies of Meterlock, or made-up projects;
- you don't access, change or keep anyone else's data, and you stop as soon as you've shown the problem;
- you give us a reasonable time to fix it before telling anyone else.

This covers Meterlock itself. It doesn't authorize testing anyone else's app or Priberry's hosted services.

## Bounty

There's no bug bounty yet. We say thank you and give credit.

## Supported versions

Only the latest published version is supported.
