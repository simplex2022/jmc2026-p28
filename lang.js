// トップとポスターのページの日英切り替え。explore/ と同じ保存キー（p28-lang）と ?lang= を使う。
(function () {
  "use strict";
  function initial() {
    var m = /[?&]lang=(ja|en)\b/.exec(location.search);
    if (m) return m[1];
    try { var saved = localStorage.getItem("p28-lang"); if (saved === "ja" || saved === "en") return saved; } catch (e) { /* 保存できない環境 */ }
    return /^ja\b/i.test(navigator.language || "ja") ? "ja" : "en";
  }
  function apply(lang) {
    document.documentElement.lang = lang;
    Array.prototype.forEach.call(document.querySelectorAll("[data-l]"), function (n) {
      n.hidden = n.getAttribute("data-l") !== lang;
    });
    var title = document.querySelector("meta[name='title-" + lang + "']");
    if (title) document.title = title.getAttribute("content");
    var b = document.getElementById("lang");
    if (b) { b.textContent = lang === "ja" ? "English" : "日本語"; b.setAttribute("lang", lang === "ja" ? "en" : "ja"); }
  }
  var lang = initial();
  apply(lang);
  var b = document.getElementById("lang");
  if (b) b.addEventListener("click", function () {
    lang = lang === "ja" ? "en" : "ja";
    try { localStorage.setItem("p28-lang", lang); } catch (e) { /* 保存できない環境 */ }
    try { var url = new URL(location.href); url.searchParams.set("lang", lang); history.replaceState(null, "", url.toString()); } catch (e) { /* 無視 */ }
    apply(lang);
  });
})();
