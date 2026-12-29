/** 测试用假 fetch：按 URL 片段分派，记录每次调用。 */
export function makeFakeFetch(routes) {
  const calls = []
  const fetchFn = async (input, init = {}) => {
    const url = String(input)
    calls.push({ url, method: String(init.method ?? "GET"), body: typeof init.body === "string" ? init.body : null, headers: init.headers ?? {} })
    for (const [fragment, make] of Object.entries(routes)) {
      if (url.includes(fragment)) {
        const { status = 200, body } = make()
        return new Response(typeof body === "string" ? body : JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        })
      }
    }
    return new Response("not found", { status: 404 })
  }
  return { fetchFn, calls }
}

export const CREDENTIALS = {
  accessKey: "AKID",
  secretKey: "SKID",
  securityToken: "STS-TOKEN",
  domainId: "bv_test",
  username: "tester",
}
