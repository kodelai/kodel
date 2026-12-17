#!/bin/sh
# kodel-desktop: launcher
# Runs the kodel the Kodel desktop app carries: its own Node and kodel.js. The kodel command the app installs
# in the PATH is a link to this file; the link is followed back into the bundle.
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
dir=$(cd "$(dirname "$self")" && pwd -P) || exit 1
# Plugins of api 2 need Node 26 LTS (docs/plugins.md): the bundled Node is one, so they run on it unless the person
# named another. Its folder goes last on PATH: the node's sandbox opens the program folders of PATH (an AppImage's
# mount is not a system folder), and a node of the person's own still comes first.
KODEL_NODE=${KODEL_NODE:-$dir/node}
PATH=${PATH:+$PATH:}$dir
export KODEL_NODE PATH
exec "$dir/node" "$dir/../lib/kodel.js" "$@"
