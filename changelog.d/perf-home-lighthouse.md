### Fixed

- **The home page no longer freezes while its 3D cards load.** The 3D scenes now start after the first paint and prepare their shaders in the background, so taps and scrolling work at once. Lighthouse mobile performance goes from about 91 to 100, with the same words and the same look.
- **The home page cards stay after you resize the window with reduced motion on.** The cards went blank on any resize, such as a split window, until the page was loaded again.
