// broken-images.js — hides a picture that cannot be loaded.
//
// Markup marks such an <img> with data-hide-broken; with the value "show-next"
// the element after it is shown in its place.
//
// An image's error event does not bubble, so one listener sits on the document
// in the capture phase. A module that writes the mark imports this one, so the
// listener is there before the first marked picture is, also for a picture that
// fails at once. Like any document listener it hears pictures that are in the
// document when they fail.

function hideBrokenImage(event) {
  var img = event.target;
  if (!img || img.tagName !== "IMG" || !img.hasAttribute("data-hide-broken")) return;
  img.style.display = "none";
  if (img.getAttribute("data-hide-broken") === "show-next" && img.nextElementSibling) {
    img.nextElementSibling.style.display = "";
  }
}

// The modules that import this one are also loaded where there is no page.
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("error", hideBrokenImage, true);
}
