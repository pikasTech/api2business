if ngx.status == 404 and ngx.ctx.retirement_filter then ngx.ctx.retirement_filter() end
