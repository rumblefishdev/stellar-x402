-- Pandoc Lua filter for the SCF milestone evidence PDF (stellar-x402).
--
-- (1) Make every Table span the full page width, each column as wide as
--     its content needs. The gfm reader gives a pipe table no widths, and
--     pandoc-typst then emits `columns: N` (auto-fit): narrow tables with
--     whitespace on the right. So set fractional widths in proportion to
--     each column's longest cell, capped so one long sentence does not
--     starve the others, with a floor so a column such as "#" still holds
--     its two characters.
--
-- (2) Center every standalone Image paragraph. Pandoc-typst emits
--     `#box(image(...))` for inline images, which is left-aligned in its
--     paragraph. We wrap the paragraph in a typst `#align(center)[...]`
--     RawBlock so figures sit centered on the page.

local MIN_CHARS, MAX_CHARS = 6, 60

local function measure(rows, longest)
  for _, row in ipairs(rows) do
    for i, cell in ipairs(row.cells) do
      local len = pandoc.text.len(pandoc.utils.stringify(cell.contents))
      if len > (longest[i] or 0) then longest[i] = len end
    end
  end
end

function Table(tbl)
  local n = #tbl.colspecs
  if n == 0 then return tbl end
  local longest = {}
  measure(tbl.head.rows, longest)
  for _, body in ipairs(tbl.bodies) do
    measure(body.head, longest)
    measure(body.body, longest)
  end
  local chars, total = {}, 0
  for i = 1, n do
    chars[i] = math.min(math.max(longest[i] or 0, MIN_CHARS), MAX_CHARS)
    total = total + chars[i]
  end
  for i, cs in ipairs(tbl.colspecs) do
    -- cs is a {align, width} pair; preserve alignment, set width.
    tbl.colspecs[i] = { cs[1], chars[i] / total }
  end
  return tbl
end

-- A Para is "image-only" when its single child is an Image (the typical
-- pandoc representation of a markdown line that contains just `![…](…)`).
local function is_image_only_para(para)
  if #para.content ~= 1 then return false end
  return para.content[1].t == "Image"
end

function Para(para)
  if not is_image_only_para(para) then return nil end
  return {
    pandoc.RawBlock("typst", "#align(center)["),
    para,
    pandoc.RawBlock("typst", "]"),
  }
end
