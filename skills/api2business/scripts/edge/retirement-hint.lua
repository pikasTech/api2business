-- Native Sub2API has already authenticated and rejected this request before routing.
-- Inspect only its small JSON error, never a request, a credential or a successful stream.
local limit = 8192
local headers = ngx.header
local kind = tostring(headers["Content-Type"] or ""):lower()
local length = tonumber(headers["Content-Length"])
if ngx.status ~= 404 or ngx.is_subrequest or ngx.req.get_method() == "HEAD"
    or (kind ~= "application/json" and not kind:match("^application/json%s*;"))
    or (headers["Content-Encoding"] and headers["Content-Encoding"] ~= "identity")
    or (length and length > limit) then return end

local path = ngx.var.uri
local routes = {
    ["/responses"] = true, ["/responses/compact"] = true, ["/chat/completions"] = true,
    ["/completions"] = true, ["/messages"] = true, ["/messages/count_tokens"] = true,
    ["/embeddings"] = true,
}
local route = path:gsub("^/v1/", "/"):gsub("^/backend%-api/codex/", "/"):gsub("/$", "")
if not routes[route] and not route:match("^/models/[^/]+$") then return end

local json = require("cjson.safe")
local function guidance(original)
    local response = json.decode(original)
    local err = type(response) == "table" and response.error
    if type(err) ~= "table" or type(err.message) ~= "string" then return original end
    local openai = err.code == "model_not_found" and err.type == "invalid_request_error"
    local anthropic = response.type == "error" and err.type == "not_found_error"
    if not openai and not anthropic then return original end
    local model = err.message:match('^Model "([^"]+)" is not available for this group$')
    if not model then return original end
    local filename = package.searchpath("retirement-hint", package.path)
    local file = filename and io.open(filename .. ".json", "rb")
    if not file then
        ngx.log(ngx.ERR, "retirement hint policy unavailable")
        return original
    end
    local raw = file:read("*a")
    file:close()
    local policy = raw and json.decode(raw)
    if type(policy) ~= "table" then
        ngx.log(ngx.ERR, "retirement hint policy invalid")
        return original
    end
    local replacement = policy[model:lower()]
    if type(replacement) ~= "string" or replacement == "" then return original end
    err.message = "OpenAI 官方已在使用 ChatGPT 订阅登录的 Codex 中退役模型 " ..
        model .. "，请改用 " .. replacement .. "。"
    if openai then err.param = "model" end
    return json.encode(response) or original
end

local chunks, size = {}, 0
headers["Content-Length"] = nil
ngx.ctx.retirement_filter = function()
    local data = ngx.arg[1] or ""
    size = size + #data
    chunks[#chunks + 1] = data
    if size <= limit and not ngx.arg[2] then
        ngx.arg[1] = nil
        return
    end
    ngx.ctx.retirement_filter = nil
    local original = table.concat(chunks)
    ngx.arg[1] = original
    if size <= limit then
        local ok, result = pcall(guidance, original)
        if ok then ngx.arg[1] = result else ngx.log(ngx.ERR, "retirement hint rewrite failed") end
    end
end
