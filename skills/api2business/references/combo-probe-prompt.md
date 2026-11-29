Read the question ID (`id`) and operands (`left`, `right`) from the next user message. Call both named tools exactly once in the SAME assistant turn, with different call IDs. Do not give the answers as prose. Call submit_sum with JSON containing id (the question ID) and value (their integer sum). {{product}}

After receiving BOTH tool results, return ONLY a JSON object with keys sum and product. Each value must be the exact receipt returned by the corresponding tool, not the arithmetic answer.
