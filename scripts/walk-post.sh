# Carries the walk between $HAND and the branches walk-out/$SEAT (pictures) and walk-in/$SEAT (what to do), in CI only.
out=/tmp/out; mkdir -p "$out"; cd "$out" || exit 1
git init -q -b out
git config user.name walk; git config user.email walk@example.com
git remote add origin "https://x-access-token:$TOKEN@github.com/$GITHUB_REPOSITORY"
last=
while true; do
  n=$(ls "$HAND" | sed -n 's/\.txt$//p' | sort -n | tail -1)
  if [ -n "$n" ] && [ "$n" != "$last" ]; then
    sips -Z 1100 "$HAND/$n.png" --out "$out/$n.png" >/dev/null
    cp "$HAND/$n.txt" "$out/"
    git add -A && git commit -qm "$n"
    git push -q origin "HEAD:refs/heads/walk-out/$SEAT" && last=$n
  fi
  if git fetch -q origin "walk-in/$SEAT" 2>/dev/null; then
    for f in $(git ls-tree --name-only FETCH_HEAD | grep '\.do$'); do
      [ -f "$HAND/$f" ] || { git show "FETCH_HEAD:$f" > "$HAND/$f.tmp" && mv "$HAND/$f.tmp" "$HAND/$f"; }
    done
  fi
  sleep 1
done
