# Contributing to Brisktab

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you open a pull request

1. **Sign the CLA.** The first time you open a pull request, a bot asks you to accept the [Contributor License Agreement](CLA.md) by posting a comment. You do this once, and it covers all your future contributions.
   *Why a CLA?* You keep the copyright to your work. The CLA lets the maintainer keep the whole project under one owner, so it can be relicensed or transferred later without tracking down every contributor.
2. **Run the tests:**
   ```bash
   npm test               # unit tests
   npm run test:browser   # end-to-end in a real Chromium (see README)
   ```
3. **Keep it focused.** One change per pull request. Follow the existing code style, and keep the project dependency-free.

## Reporting bugs

Open an issue with the steps to reproduce, what you expected, what happened, your OS, your Chrome version, and the output of `npx brisktab doctor` (or `npm run doctor` in a clone).

## Other ways to help

Star the repository, tell people who might find Brisktab useful, or support its development on [Patreon](https://www.patreon.com/Brisktab) or [Buy Me a Coffee](https://www.buymeacoffee.com/brisktab).

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), with the additional grants in the [CLA](CLA.md).
