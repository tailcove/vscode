# Development

## Build and test

```sh
npm ci
npm run lint
npm test
npm run build
```

Press F5 in VS Code with this folder open to start an Extension Development Host. Bugs and ideas go in
[the issue tracker](https://github.com/tailcove/vscode/issues).

To package the extension and install your build:

```sh
npm ci
npm run package
code --install-extension tailcove.vsix
```
