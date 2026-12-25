// Adds .in to each .rv block and decay chart (.dc) as it scrolls into view; home.css draws the rest, and shows it at rest under reduced motion.
const io = new IntersectionObserver((entries) => entries.forEach((en) => {
  if (!en.isIntersecting) return;
  io.unobserve(en.target);
  en.target.classList.add('in');
}), { threshold: 0.1 });
document.querySelectorAll('.rv, .dc').forEach((el) => io.observe(el));
