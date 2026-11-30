# syntax=docker/dockerfile:1
# A stand-in for the Storage Box in run.sh: OpenSSH's SFTP server with one user, `pgbackrest`
# (5432), whose key run.sh mounts at /etc/ssh/authorized_keys/pgbackrest. Host keys of every type
# are made at build, so libssh2 negotiates ECDSA first, as it does with the Storage Box.
# The same pinned base as deploy/pgbackrest/Dockerfile.
ARG DEBIAN_IMAGE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
FROM ${DEBIAN_IMAGE}
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /run/sshd /etc/ssh/authorized_keys \
  && ssh-keygen -A \
  && useradd --uid 5432 --create-home --shell /usr/sbin/nologin pgbackrest \
  && mkdir /home/pgbackrest/repo && chown pgbackrest: /home/pgbackrest/repo \
  && printf '%s\n' 'AuthorizedKeysFile /etc/ssh/authorized_keys/%u' 'StrictModes no' \
    'PasswordAuthentication no' 'Subsystem sftp internal-sftp' > /etc/ssh/sshd_config.d/test.conf
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
