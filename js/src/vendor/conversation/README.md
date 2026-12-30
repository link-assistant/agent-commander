From [link-assistant/conversation at 506ea9d](https://github.com/link-assistant/conversation/tree/506ea9d4c02b5aed78fa7176a54ec36b206fbc3c), public domain.
The registry build of 0.11.30 lacks interchange, continuation and store support.
These are the runtime files from the previously pinned archive. The only source
change aliases lino-objects-codec 0.7 as conversation-lino-codec so Commander can
continue using 1.x. Switch to the registry release once it passes the interop tests.
