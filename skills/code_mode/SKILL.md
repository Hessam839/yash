---
name: code_mode
description: Batch independent workspace and registered tool calls in one compact JSON script.
---

# Code mode

Optional: register this file as `ext_code_mode` (`kind: "skill"`) in trusted config to make the guide discoverable through `list_capabilities`. The `code_mode` tool itself does not require that registration.

1. Use `load_capabilities` to expose `code_mode` and any deferred capabilities the script needs. Wait for the next model request before using them. Loading does not grant approval.
2. Call `code_mode` with `code` set to a JSON array encoded as a string. Each step has `name`, an `arguments` object, and optional `keep: true`. Keep only outputs needed for the next decision; the batch always reports failures. Example script:

   ```json
   [
     {"name":"file_system","arguments":{"operation":"list_dir","path":"."}},
     {"name":"file_system","arguments":{"operation":"read_file","path":"package.json"},"keep":true}
   ]
   ```

3. Use up to eight sequential steps. Allowed targets: `file_system`, exposed memory tools, and exposed registered functions, MCP tools, or skills. Each step uses its normal approval and validation. No shell, JavaScript, or nested batches.
4. Arguments are fixed up front. If a later call needs earlier output, use a separate request. A failed or denied step stops the script; prior effects remain. Check them before retrying.
