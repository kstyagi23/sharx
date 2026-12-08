# Plugin API

Plugins are **trusted local code with your full permissions**. Review the source before approval. The entrypoint SHA-256 is checked before every lifecycle invocation; this is not dependency signing or sandboxing.

Write a self-contained ESM `.mjs` file:

```js
export default {
  hooks: {
    'pre-connect': async context => {
      // context: {event, name, operation, server, error?}
      // server contains sanitized metadata, not passwords/key contents.
    },
    'post-connect': async context => {},
    'post-disconnect': async context => {},
    'on-error': async context => {},
  },
};
```

Then:

```sh
sharx plugin add ./my-plugin.mjs
sharx plugin list
sharx --no-hooks exec production -- uname -a
sharx plugin remove my-plugin
```

`--name` overrides the filename-based plugin identifier. `--yes` explicitly approves a scripted installation; it does not make the plugin safe.

The approved entrypoint is copied into the registry's `plugins/` directory with a content-derived filename. Replacing its contents requires removal and a new approval. Relative dependencies are not copied; bundle dependencies into one file or intentionally manage trusted dependencies yourself.

Hooks run global local-shell commands, then profile local-shell commands, then installed plugin handlers. Events fire before authentication, after authentication, after disconnect, and on errors. A failed pre-/post-connect handler prevents the requested SSH operation; post-disconnect failures are warnings. An on-error failure does not replace the original error.

Each plugin handler has a 30-second application-level deadline. This does not interrupt blocking JS or kill arbitrary work a trusted plugin started. Plugins must release resources and return; a separate process is needed if you require hard isolation.

Use `startup` on a profile for remote commands such as tmux. Local hooks are not remote session commands.
