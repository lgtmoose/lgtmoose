/** The start of a line, after an event stream's `data:`, or what comes before a key, then `"_meta": null`. Never inside a JSON string. */
const NULL_META = /(^(?:data:)?|[{,])([ \t]*"_meta"[ \t]*:[ \t]*)null/gm;

/**
 * Wraps `fetch` so a null `_meta` in an MCP server's answer reads as an empty one (NIC-2397). The
 * SDK refuses a whole message for it before the coworker sees any of it, and some servers write
 * every unset field as null. The answer is passed on line by line, so a stream isn't held up.
 */
export function withoutNullMeta(fetchFn: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    const type = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || response.body === null) return response;
    if (!/^(?:application\/json|text\/event-stream)\b/i.test(type)) return response;
    let rest = "";
    const lines = new TransformStream<string, string>({
      transform(chunk, controller) {
        // Only the new part is searched, so a long line that comes in many parts stays quick.
        const end = Math.max(chunk.lastIndexOf("\n"), chunk.lastIndexOf("\r")) + 1;
        if (end === 0) {
          rest += chunk;
          return;
        }
        controller.enqueue((rest + chunk.slice(0, end)).replace(NULL_META, "$1$2{}"));
        rest = chunk.slice(end);
      },
      flush(controller) {
        controller.enqueue(rest.replace(NULL_META, "$1$2{}"));
      },
    });
    const body = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(lines)
      .pipeThrough(new TextEncoderStream());
    return new Response(body, { status: response.status, headers: response.headers });
  };
}
