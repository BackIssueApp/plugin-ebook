# Vendored: nodemailer

- Source: https://www.npmjs.com/package/nodemailer (https://github.com/nodemailer/nodemailer)
- Version: 11.4.1
- License: MIT-0 (see `LICENSE` in this directory)

Sends the "Send to Kindle" emails. Vendored because plugins are installed as a
plain zip, without an `npm install`; it has no dependencies of its own.

This is the package's `dist/esm` folder with the `.d.ts` files left out. To
update: `npm pack nodemailer`, re-copy `dist/esm/**/*.js`, `dist/esm/package.json`
and `LICENSE`, and change the version here. No local patches are applied.
