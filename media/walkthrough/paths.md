# Marks missing?

Your stack traces carry the path the file had on the server, like `/var/www/carnetwork/app/Http/Kernel.php`. Your
repository has `app/Http/Kernel.php`. Tailcove strips the usual roots (`/var/www/html/`, `/app/`, `/usr/src/app/`) by
itself. If your app runs from somewhere else, open the source's settings on tailcove.dev and add the part before your
repository's path, here `/var/www/carnetwork/`, under **Code links, Path prefixes to remove**.

Two more reasons a line has no mark: errors raised inside `vendor/` or `node_modules/` are skipped on purpose, and an
issue only gets its line from its next occurrence after 30 November 2026.
