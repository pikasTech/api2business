-- Run inside the same OpenResty image, with this directory mounted read-only.
package.cpath = "/usr/local/openresty/lualib/?.so;" .. package.cpath
package.path = "./?.lua;" .. package.path
local json = require("cjson.safe")
local open = io.open
local data = '{"gpt-5.5":"gpt-6.3-astra"}'
local reads, errors = 0, 0
io.open = function(path,mode)
    if path == "./retirement-hint.lua.json" then
        reads = reads + 1
        if not data then return nil end
        return {read=function() return data end, close=function() end}
    end
    return open(path,mode)
end
package.loaded["hot-loader"] = {run=function(file) dofile(file) end}
local function request(uri,status,parts,settings)
    settings = settings or {}
    ngx = {
        ctx={}, status=status, header={["Content-Type"]=settings.kind or "application/json; charset=utf-8",
            ["Content-Length"]=settings.size, ["Content-Encoding"]=settings.encoding},
        var={uri=uri}, req={get_method=function() return settings.method or "POST" end},
        log=function() errors = errors+1 end,
    }
    dofile("retirement-header.lua")
    local response = {}
    for i,chunk in ipairs(parts) do
        ngx.arg = {chunk,i==#parts}
        dofile("retirement-body.lua")
        assert(ngx.arg[2] == (i==#parts))
        response[#response+1] = ngx.arg[1] or ""
    end
    return table.concat(response)
end
local message = 'Model "GPT-5.5" is not available for this group'
local payload = json.encode({error={code="model_not_found", type="invalid_request_error",message=message},id="kept"})
local path = "/v1/responses"
for _,route in ipairs({path,"/responses","/backend-api/codex/responses","/v1/responses/compact",
    "/v1/chat/completions","/v1/models/gpt-5.5"}) do
    local answer = json.decode(request(route,404,{payload:sub(1,13),payload:sub(14),""},{size=#payload}))
    assert(answer.id == "kept" and answer.error.param == "model" and answer.error.code == "model_not_found")
    assert(answer.error.message:find("退役") and answer.error.message:find("gpt-6.3-astra",1,true))
    assert(ngx.header["Content-Length"] == nil)
end
local anthropic = json.encode({type="error",error={type="not_found_error",message=message}})
local reply = json.decode(request("/v1/messages",404,{anthropic}))
assert(reply.type=="error" and reply.error.type=="not_found_error" and reply.error.message:find("退役"))
assert(not reply.error.param)
assert(reads==7 and errors==0)
for _,status in ipairs({200,400,401,403,429,500,502,503}) do
    assert(request(path,status,{payload},{size=#payload})==payload and ngx.header["Content-Length"]==#payload)
end
for _,opts in ipairs({{kind="text/event-stream"},{encoding="gzip"},{size=9000},{method="HEAD"}}) do
    assert(request(path,404,{payload},opts)==payload)
end
assert(request("/api/v1/admin/groups",404,{payload})==payload)
local large = string.rep("a",9000)
assert(request(path,404,{"pre",large,"tail"})=="pre"..large.."tail")
for _,body in ipairs({"missing","{}","null",payload:gsub("model_not_found","wrong"),(payload:gsub("for this group","here"))}) do
    assert(request(path,404,{body})==body)
end
assert(reads==7 and errors==0)
local other = payload:gsub("GPT%-5.5","gpt-5.50")
assert(request(path,404,{other})==other)
data = '{"gpt-5.5":"gpt-6.2-sol"}'
assert(request(path,404,{payload}):find("gpt-6.2-sol",1,true))
data = "{}"
assert(request(path,404,{payload})==payload)
data = nil
assert(request(path,404,{payload})==payload)
data = "{"
assert(request(path,404,{payload})==payload)
assert(errors==2)
print("ok: split responses, status, encoding, bounds, exact rejection, hot replacement, removal, invalid policy")
