// [data-scroll-x]: data-more is set while more sits off the right edge, and lagoon-page.css fades that edge only then.
// A region that scrolls and holds nothing focusable joins the tab order, so keyboard users can scroll it.
document.querySelectorAll('[data-scroll-x]').forEach((el) => {
  const caption = el.querySelector('caption');
  const needsStop = !el.querySelector('a[href], button, input, select, textarea, [tabindex]');
  const update = () => {
    el.toggleAttribute('data-more', el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    if (!needsStop) return;
    if (el.scrollWidth > el.clientWidth + 1) {
      el.tabIndex = 0;
      if (caption) { el.setAttribute('role', 'region'); el.setAttribute('aria-label', caption.textContent.trim()); }
    } else {
      ['tabindex', 'role', 'aria-label'].forEach((name) => el.removeAttribute(name));
    }
  };
  el.addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  update();
});
