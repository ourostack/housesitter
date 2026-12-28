FROM node:24-bookworm
ARG NEW
ARG OLD
ARG RUN
RUN apt-get update -qq && apt-get install -y -qq openssh-server procps >/dev/null && mkdir -p /run/sshd /run/kvmd /tmp/see/state && echo 0123456789abcdef0123456789abcdef > /etc/machine-id
# The release under test the way the README says; both also as plain checkouts, for the cases that mix them.
RUN npm install -g "github:ourostack/housesitter#$RUN" && for v in $OLD $NEW; do git clone -q --depth 1 --branch "$v" https://github.com/ourostack/housesitter "/rel/$v" && (cd "/rel/$v" && npm install --omit=dev --no-audit --no-fund); done
COPY security /usr/bin/security
COPY kvm-web.mjs /kvm-web.mjs
RUN chmod 755 /usr/bin/security && printf 'PermitRootLogin yes\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/see.conf && ssh-keygen -A \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj /CN=pretend -keyout /tmp/see/key.pem -out /tmp/see/cert.pem 2>/dev/null
CMD ["/usr/sbin/sshd", "-D", "-e"]
