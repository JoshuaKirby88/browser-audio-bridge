/** Runs in the page, so keep this function independent of module state. */
export function inspectElements(nodes: Element[]) {
  return nodes.map((el) => {
    const rect = el.getBoundingClientRect();
    let left = Math.max(0, rect.left),
      top = Math.max(0, rect.top);
    let right = Math.min(innerWidth, rect.right),
      bottom = Math.min(innerHeight, rect.bottom);
    let rendered = el.isConnected && rect.width > 0 && rect.height > 0;
    for (
      let ancestor: Element | null = el;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      if (
        style.visibility !== "visible" ||
        style.display === "none" ||
        Number(style.opacity) === 0
      )
        rendered = false;
      if (ancestor !== el) {
        const bounds = ancestor.getBoundingClientRect();
        if (/hidden|clip|scroll|auto/.test(style.overflowX)) {
          left = Math.max(left, bounds.left);
          right = Math.min(right, bounds.right);
        }
        if (/hidden|clip|scroll|auto/.test(style.overflowY)) {
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
    }
    const visibleInViewport = rendered && right > left && bottom > top;
    const enabled =
      !el.matches(":disabled") &&
      !el.closest('[aria-disabled="true"], [inert]');
    const hit = visibleInViewport
      ? document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      : null;
    const actionable =
      visibleInViewport &&
      enabled &&
      hit !== null &&
      (hit === el || el.contains(hit));
    const labelledBy = el
      .getAttribute("aria-labelledby")
      ?.trim()
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    const labels =
      "labels" in el
        ? Array.from(
            (el as HTMLInputElement).labels ?? [],
            (label) => label.textContent ?? "",
          )
            .join(" ")
            .trim()
        : "";
    const nativeRole =
      el instanceof HTMLInputElement
        ? (
            {
              button: "button",
              submit: "button",
              reset: "button",
              checkbox: "checkbox",
              radio: "radio",
              range: "slider",
              number: "spinbutton",
              search: "searchbox",
              email: "textbox",
              text: "textbox",
              tel: "textbox",
              url: "textbox",
            } as Record<string, string>
          )[el.type]
        : el instanceof HTMLTextAreaElement
          ? "textbox"
          : el instanceof HTMLSelectElement
            ? el.multiple || el.size > 1
              ? "listbox"
              : "combobox"
            : el instanceof HTMLAnchorElement
              ? "link"
              : el.tagName.toLowerCase();
    const role =
      el.getAttribute("role") || nativeRole || el.tagName.toLowerCase();
    const name =
      labelledBy ||
      el.getAttribute("aria-label") ||
      labels ||
      (el as HTMLElement).innerText ||
      (role === "button" && el instanceof HTMLInputElement ? el.value : "") ||
      "";
    const selector = el.id ? `#${CSS.escape(el.id)}` : undefined;
    const locator =
      selector && el.ownerDocument.querySelectorAll(selector).length === 1
        ? { by: "css" as const, value: selector }
        : undefined;
    return {
      role,
      name,
      ...(locator ? { locator } : {}),
      disabled: !enabled,
      present: el.isConnected,
      visibleInViewport,
      enabled,
      actionable,
    };
  });
}
