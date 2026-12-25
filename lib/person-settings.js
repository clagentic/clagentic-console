// The settings a person carries to every device: one row each. `name` is the
// field in the user record, in the request body and in the answer. A row here is
// all the server needs to store a further one (lib/users-preferences.js,
// lib/server-settings.js).

var isChatWidth = require("./chat-width").isChatWidth;
var isSessionListAvatars = require("./session-list-avatars").isSessionListAvatars;

var PERSON_SETTINGS = [
  { name: "chatWidth", path: "/api/user/chat-width", getter: "getChatWidth", setter: "setChatWidth",
    isValid: isChatWidth, error: "Invalid chat width" },
  { name: "sessionListAvatars", path: "/api/user/session-list-avatars", getter: "getSessionListAvatars", setter: "setSessionListAvatars",
    isValid: isSessionListAvatars, error: "Invalid session list avatars value" },
];

module.exports = { PERSON_SETTINGS: PERSON_SETTINGS };
