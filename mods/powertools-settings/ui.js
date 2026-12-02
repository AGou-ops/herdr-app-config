import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, Textarea } from "gpui-base";

export const icon = (name, size) => svg(`mods/${name === "up" || name === "down" ? "powertools-settings" : "workspace-chrome"}/${name}.svg`).size(size).flex_none();

export function button(t, id, label, action, glyph, primary = false) {
  const b = h_flex().id(id).h(28).flex_none().items_center().justify_center().rounded(7)
    .text_size(12.5).text_color(primary ? t.solid_foreground : t.foreground)
    .when(Boolean(action), el => el.cursor_pointer().hover(s => s.bg(primary ? t.accent : t.hover)).on_click((_e, cx) => action(cx)))
    .when(!action, el => el.opacity(0.35));
  return glyph ? b.w(28).tooltip(label).child(icon(glyph, 14))
    : b.px(10).border_1().border_color(t.border).bg(primary ? t.solid : t.raised).child(label);
}

export function toggle(t, id, label, on, action) {
  return h_flex().id(id).w(32).h(18).p(2).items_center().flex_none().rounded(10)
    .bg(on ? t.accent : t.input).when(on, el => el.justify_end())
    .cursor_pointer().tooltip(label).on_click((_e, cx) => action(cx))
    .child(div().size(14).rounded(7).bg(on ? t.accent_foreground : t.foreground));
}

export function row(t, title, detail, control) {
  return h_flex().w_full().py(12).gap(12).items_center().border_b(1).border_color(t.border)
    .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(14).text_color(t.foreground).child(title))
      .when(Boolean(detail), el => el.child(div().text_size(12).text_color(t.dim).child(detail))))
    .child(control);
}

export function input(t, state, multiline = false) {
  return (multiline ? Textarea.new(state).h(55).py(4) : Input.new(state).h(30))
    .w_full().px(8).rounded(6).bg(t.background).border_1().border_color(t.input).text_size(13).text_color(t.foreground);
}
