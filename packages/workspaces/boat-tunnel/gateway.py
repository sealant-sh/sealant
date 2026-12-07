"""One WireGuard peer, one Docker reach network. No resource port is published."""
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import selectors
import signal
import shlex
import socket
import stat
import struct
import subprocess
import sys
import threading
import time

ROOT = Path('/run/sealant-tunnel')
GATEWAY = '100.127.255.253'
CLIENT = '100.127.255.254'
TUNNEL = ipaddress.ip_network('100.127.255.252/30')
PORT = 51820
SERVER_FORMAT = 'sealant-resource-tunnel-v1'
CLIENT_FORMAT = 'sealant-node-resource-tunnel-client-v1'
ROUTE_FORMAT = 'sealant-node-workspace-route-v1'
UNIX_RELAY_ENDPOINT = 'unix:/run/sealant-relay/carrier.sock'
UNIX_RELAY_PATH = '/run/sealant-relay/carrier.sock'
RELAY_LOOPBACK_IP = '127.0.0.1'
RELAY_LOOPBACK_PORT = 51821
RELAY_MAX_QUEUE = 256
DOCKER_DNS = '127.0.0.11'
DNS_UPSTREAM_TIMEOUT = 2.0
DNS_MAX_WORKERS = 16
PRIVATE_NETWORKS = (
    ipaddress.ip_network('10.0.0.0/8'),
    ipaddress.ip_network('172.16.0.0/12'),
    ipaddress.ip_network('192.168.0.0/16'),
)
ALIAS_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$')
MAX_ALIASES = 64


class Refusal(ValueError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


def is_private_ipv4(address):
    return isinstance(address, ipaddress.IPv4Address) and any(address in parent for parent in PRIVATE_NETWORKS)


def is_private_ipv4_network(network):
    return isinstance(network, ipaddress.IPv4Network) and any(network.subnet_of(parent) for parent in PRIVATE_NETWORKS)


def key(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9+/]{43}=', value):
        raise Refusal('invalid-key')
    raw = base64.b64decode(value, validate=True)
    if len(raw) != 32 or raw == b'\0' * 32 or base64.b64encode(raw).decode() != value:
        raise Refusal('invalid-key')
    return value


def parse_reach_subnet(value):
    if not isinstance(value, str):
        raise Refusal('invalid-reach-network')
    network = ipaddress.ip_network(value, strict=True)
    if network.version != 4 or network.prefixlen != 27 or not is_private_ipv4_network(network) or network.overlaps(TUNNEL):
        raise Refusal('invalid-reach-network')
    return network


def parse_endpoint(value, reach_network):
    if not isinstance(value, str):
        raise Refusal('invalid-endpoint')
    if value == UNIX_RELAY_ENDPOINT:
        return UNIX_RELAY_ENDPOINT
    if value.count(':') != 1:
        raise Refusal('invalid-endpoint')
    host, port_text = value.split(':', 1)
    if not re.fullmatch(r'[1-9][0-9]{0,4}', port_text):
        raise Refusal('invalid-endpoint')
    port = int(port_text)
    if not (1 <= port <= 65535):
        raise Refusal('invalid-endpoint')
    if host == 'host.docker.internal':
        return f'{host}:{port}'
    try:
        address = ipaddress.IPv4Address(host)
    except ValueError as error:
        raise Refusal('invalid-endpoint') from error
    if str(address) != host or not is_private_ipv4(address) or address in reach_network or address in TUNNEL:
        raise Refusal('invalid-endpoint')
    return f'{address}:{port}'


def parse_aliases(value):
    if not isinstance(value, list) or len(value) > MAX_ALIASES:
        raise Refusal('invalid-aliases')
    cleaned = []
    for item in value:
        if not isinstance(item, str) or not ALIAS_RE.fullmatch(item) or item == 'invalid':
            raise Refusal('invalid-aliases')
        cleaned.append(item)
    return sorted(set(cleaned))


def parse_server_config(value):
    if set(value) != {'format', 'binding', 'privateKey', 'publicKey', 'peerKey', 'subnet', 'bridge'}:
        raise Refusal('invalid-config')
    if value['format'] != SERVER_FORMAT or not isinstance(value['binding'], str) or not re.fullmatch(r'[a-f0-9]{64}', value['binding']):
        raise Refusal('invalid-binding')
    for name in ('privateKey', 'publicKey', 'peerKey'):
        key(value[name])
    network = parse_reach_subnet(value['subnet'])
    bridge = ipaddress.ip_address(value['bridge'])
    if bridge not in network.hosts():
        raise Refusal('invalid-reach-network')
    return {**value, 'subnet': str(network), 'bridge': str(bridge)}


def parse_client_config(value):
    expected_keys = {
        'format', 'binding', 'keyGeneration', 'privateKey', 'publicKey', 'peerKey',
        'subnet', 'endpoint', 'keepaliveSeconds', 'aliases',
    }
    if set(value) != expected_keys:
        raise Refusal('invalid-config')
    if value['format'] != CLIENT_FORMAT or not isinstance(value['binding'], str) or not re.fullmatch(r'[a-f0-9]{64}', value['binding']):
        raise Refusal('invalid-binding')
    if type(value['keyGeneration']) is not int or not (1 <= value['keyGeneration'] <= 0x7fffffff):
        raise Refusal('invalid-key-generation')
    for name in ('privateKey', 'publicKey', 'peerKey'):
        key(value[name])
    if value['privateKey'] in (value['publicKey'], value['peerKey']) or value['publicKey'] == value['peerKey']:
        raise Refusal('key-binding-conflict')
    network = parse_reach_subnet(value['subnet'])
    endpoint = parse_endpoint(value['endpoint'], network)
    if type(value['keepaliveSeconds']) is not int or not (1 <= value['keepaliveSeconds'] <= 300):
        raise Refusal('invalid-keepalive')
    aliases = parse_aliases(value['aliases'])
    return {**value, 'subnet': str(network), 'endpoint': endpoint, 'aliases': aliases}


def parse_config(value):
    if not isinstance(value, dict):
        raise Refusal('invalid-config')
    fmt = value.get('format')
    if fmt == SERVER_FORMAT:
        return parse_server_config(value)
    if fmt == CLIENT_FORMAT:
        return parse_client_config(value)
    raise Refusal('invalid-binding')


def parse_route_config(value):
    if not isinstance(value, dict) or set(value) != {'format', 'gateway', 'subnet'}:
        raise Refusal('invalid-config')
    if value['format'] != ROUTE_FORMAT:
        raise Refusal('invalid-binding')
    network = parse_reach_subnet(value['subnet'])
    gateway_raw = value['gateway']
    if not isinstance(gateway_raw, str):
        raise Refusal('invalid-gateway')
    try:
        gateway = ipaddress.IPv4Address(gateway_raw)
    except ValueError as error:
        raise Refusal('invalid-gateway') from error
    if str(gateway) != gateway_raw or not is_private_ipv4(gateway) or gateway in network or gateway in TUNNEL:
        raise Refusal('invalid-gateway')
    return {'format': ROUTE_FORMAT, 'gateway': str(gateway), 'subnet': str(network)}


def public(config):
    return {name: value for name, value in config.items() if name != 'privateKey'}


def run(*args, data=None, pass_fds=()):
    result = subprocess.run(args, input=data, capture_output=True, timeout=5, pass_fds=pass_fds)
    if result.returncode:
        raise Refusal('gateway-command-refused')
    return result.stdout.decode().strip()


def verify_keypair_binding(config):
    measured = run('wg', 'pubkey', data=(config['privateKey'] + '\n').encode())
    if measured != config['publicKey'] or measured == config['peerKey']:
        raise Refusal('key-binding-conflict')


def interface(config):
    found = []
    network = ipaddress.ip_network(config['subnet'])
    for item in json.loads(run('ip', '-j', '-4', 'addr', 'show')):
        for address in item.get('addr_info', []):
            if ipaddress.ip_address(address['local']) in network:
                found.append((item['ifname'], address['local']))
    if len(found) != 1 or not re.fullmatch(r'[a-zA-Z0-9_-]{1,15}', found[0][0]):
        raise Refusal('reach-interface-unavailable')
    return found[0]


def client_interface(config):
    found = []
    reach = ipaddress.ip_network(config['subnet'])
    for item in json.loads(run('ip', '-j', '-4', 'addr', 'show')):
        ifname = item.get('ifname', '')
        if ifname in ('lo', 'wg0'):
            continue
        for address in item.get('addr_info', []):
            local_ip = address['local']
            prefixlen = address['prefixlen']
            local_net = ipaddress.ip_network(f'{local_ip}/{prefixlen}', strict=False)
            found.append((ifname, local_ip, local_net))
    if len(found) != 1 or not re.fullmatch(r'[a-zA-Z0-9_-]{1,15}', found[0][0]):
        raise Refusal('local-interface-unavailable')
    ifname, local_ip, local_net = found[0]
    if not is_private_ipv4_network(local_net) or local_net.overlaps(reach) or local_net.overlaps(TUNNEL):
        raise Refusal('invalid-local-network')
    return ifname, local_ip, str(local_net)


def resolve_endpoint(config):
    if config['endpoint'] == UNIX_RELAY_ENDPOINT:
        return RELAY_LOOPBACK_IP, RELAY_LOOPBACK_PORT
    host, port_text = config['endpoint'].split(':', 1)
    port = int(port_text)
    if host == 'host.docker.internal':
        try:
            infos = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_DGRAM)
        except OSError as error:
            raise Refusal('endpoint-unresolvable') from error
        if not infos:
            raise Refusal('endpoint-unresolvable')
        resolved_host = infos[0][4][0]
    else:
        resolved_host = host
    try:
        address = ipaddress.IPv4Address(resolved_host)
    except ValueError as error:
        raise Refusal('invalid-endpoint') from error
    reach = ipaddress.ip_network(config['subnet'])
    if not is_private_ipv4(address) or address in reach or address in TUNNEL:
        raise Refusal('invalid-endpoint')
    return str(address), port


def rules(config, reach, local):
    chains = {
        'INPUT': ['-i lo -j ACCEPT', '-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
                  '-p udp --dport 51820 -j ACCEPT',
                  f'-i wg0 -s {CLIENT}/32 -d {GATEWAY}/32 -p udp --dport 53 -j ACCEPT',
                  f'-i wg0 -s {CLIENT}/32 -d {GATEWAY}/32 -p tcp --dport 53 -j ACCEPT'],
        'OUTPUT': ['-o lo -j ACCEPT', '-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
                   '-p udp --sport 51820 -j ACCEPT'],
        'FORWARD': [f'-i wg0 -d {config["bridge"]}/32 -j REJECT',
                    f'-i wg0 -d {local}/32 -j REJECT',
                    f'-i wg0 -o {reach} -s {CLIENT}/32 -d {config["subnet"]} -j ACCEPT',
                    f'-i {reach} -o wg0 -d {CLIENT}/32 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT'],
    }
    return {chain: [entry.split() for entry in entries] for chain, entries in chains.items()}


def client_rules(config, local_iface, local_ip, local_subnet, relay_ip, relay_port):
    input_rules = [
        '-i lo -j ACCEPT',
        '-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
    ]
    output_rules = [
        '-o lo -j ACCEPT',
        '-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
    ]
    if relay_ip != RELAY_LOOPBACK_IP:
        input_rules.append(f'-i {local_iface} -s {relay_ip}/32 -p udp --sport {relay_port} -j ACCEPT')
        output_rules.append(f'-o {local_iface} -d {relay_ip}/32 -p udp --dport {relay_port} -j ACCEPT')
    input_rules.extend([
        f'-i {local_iface} -s {local_subnet} -d {local_ip}/32 -p udp --dport 53 -j ACCEPT',
        f'-i {local_iface} -s {local_subnet} -d {local_ip}/32 -p tcp --dport 53 -j ACCEPT',
    ])
    output_rules.extend([
        f'-o wg0 -s {CLIENT}/32 -d {GATEWAY}/32 -p udp --dport 53 -j ACCEPT',
        f'-o wg0 -s {CLIENT}/32 -d {GATEWAY}/32 -p tcp --dport 53 -j ACCEPT',
        # Never allow tunnel DNS or reach-subnet packets to leak out the physical interface.
        f'-o {local_iface} -d {GATEWAY}/32 -j REJECT',
        f'-o {local_iface} -d {config["subnet"]} -j REJECT',
        f'-o {local_iface} -p udp --dport 53 -j ACCEPT',
        f'-o {local_iface} -p tcp --dport 53 -j ACCEPT',
    ])
    chains = {
        'INPUT': input_rules,
        'OUTPUT': output_rules,
        'FORWARD': [
            f'-i {local_iface} -o wg0 -s {local_subnet} -d {config["subnet"]} -j ACCEPT',
            f'-i {local_iface} -o wg0 -s {local_subnet} -d {GATEWAY}/32 -p udp --dport 53 -j ACCEPT',
            f'-i {local_iface} -o wg0 -s {local_subnet} -d {GATEWAY}/32 -p tcp --dport 53 -j ACCEPT',
            f'-i wg0 -o {local_iface} -d {local_subnet} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
        ],
    }
    return {chain: [entry.split() for entry in entries] for chain, entries in chains.items()}


def verify_iptables_chains(expected_rules):
    def normalized(tokens):
        result = []
        index = 0
        while index < len(tokens):
            if tokens[index:index + 2] in (['-m', 'udp'], ['-m', 'tcp'], ['--reject-with', 'icmp-port-unreachable']):
                index += 2
                continue
            if index > 0 and tokens[index - 1] == '--ctstate':
                result.append(','.join(sorted(tokens[index].split(','))))
            else:
                result.append(tokens[index])
            index += 1
        if len(result) % 2:
            raise Refusal('gateway-policy-changed')
        return sorted(zip(result[::2], result[1::2]))

    for chain, entries in expected_rules.items():
        lines = run('iptables', '-S', chain).splitlines()
        observed = [normalized(shlex.split(line)) for line in lines[1:]]
        expected = [normalized(['-A', chain, *entry]) for entry in entries]
        if not lines or lines[0] != '-P ' + chain + ' DROP' or observed != expected:
            raise Refusal('gateway-policy-changed')


def apply(config):
    reach, local = interface(config)
    # Keep the encrypted interface down until every boundary is in place, including retries.
    if Path('/sys/class/net/wg0').exists():
        run('ip', 'link', 'del', 'wg0')
    for chain in ('INPUT', 'OUTPUT', 'FORWARD'):
        run('iptables', '-w', '2', '-P', chain, 'DROP')
        run('iptables', '-w', '2', '-F', chain)
    # The key travels only in stdin and an anonymous descriptor, never argv, env or a disk file.
    descriptor = os.memfd_create('wireguard-private', os.MFD_CLOEXEC)
    try:
        os.write(descriptor, (config['privateKey'] + '\n').encode())
        os.lseek(descriptor, 0, os.SEEK_SET)
        measured = run('wg', 'pubkey', data=(config['privateKey'] + '\n').encode())
        if measured != config['publicKey'] or measured == config['peerKey']:
            raise Refusal('key-binding-conflict')
        if not Path('/sys/class/net/wg0').exists():
            run('ip', 'link', 'add', 'wg0', 'type', 'wireguard')
        run('wg', 'set', 'wg0', 'listen-port', str(PORT), 'private-key', '/proc/self/fd/' + str(descriptor),
            'peer', config['peerKey'], 'allowed-ips', CLIENT + '/32', pass_fds=(descriptor,))
    finally:
        os.close(descriptor)
    run('ip', 'address', 'replace', GATEWAY + '/30', 'dev', 'wg0')
    for chain, entries in rules(config, reach, local).items():
        for entry in entries:
            run('iptables', '-w', '2', '-A', chain, *entry)
    # Preserve Docker's embedded-DNS NAT rules. Own only this named POSTROUTING chain.
    existing = run('iptables', '-t', 'nat', '-S')
    if '-N SEALANT-TUNNEL' not in existing:
        run('iptables', '-w', '2', '-t', 'nat', '-N', 'SEALANT-TUNNEL')
    run('iptables', '-w', '2', '-t', 'nat', '-F', 'SEALANT-TUNNEL')
    if '-A POSTROUTING -j SEALANT-TUNNEL' not in existing:
        run('iptables', '-w', '2', '-t', 'nat', '-A', 'POSTROUTING', '-j', 'SEALANT-TUNNEL')
    run('iptables', '-w', '2', '-t', 'nat', '-A', 'SEALANT-TUNNEL', '-s', CLIENT + '/32',
        '-d', config['subnet'], '-o', reach, '-j', 'MASQUERADE')
    run('ip', 'link', 'set', 'wg0', 'mtu', '1380', 'up')


def apply_client(config):
    local_iface, local_ip, local_subnet = client_interface(config)
    relay_ip, relay_port = resolve_endpoint(config)
    if relay_ip == local_ip:
        raise Refusal('invalid-endpoint')
    verify_keypair_binding(config)
    if Path('/sys/class/net/wg0').exists():
        run('ip', 'link', 'del', 'wg0')
    for chain in ('INPUT', 'OUTPUT', 'FORWARD'):
        run('iptables', '-w', '2', '-P', chain, 'DROP')
        run('iptables', '-w', '2', '-F', chain)
    descriptor = os.memfd_create('wireguard-private', os.MFD_CLOEXEC)
    try:
        os.write(descriptor, (config['privateKey'] + '\n').encode())
        os.lseek(descriptor, 0, os.SEEK_SET)
        run('ip', 'link', 'add', 'wg0', 'type', 'wireguard')
        wg_args = ['wg', 'set', 'wg0']
        if config['endpoint'] == UNIX_RELAY_ENDPOINT:
            wg_args.extend(['listen-port', str(PORT)])
        wg_args.extend([
            'private-key', '/proc/self/fd/' + str(descriptor),
            'peer', config['peerKey'],
            'endpoint', f'{relay_ip}:{relay_port}',
            'allowed-ips', f"{config['subnet']},{GATEWAY}/32",
            'persistent-keepalive', str(config['keepaliveSeconds']),
        ])
        run(*wg_args, pass_fds=(descriptor,))
    finally:
        os.close(descriptor)
    run('ip', 'address', 'replace', CLIENT + '/30', 'dev', 'wg0')
    for chain, entries in client_rules(config, local_iface, local_ip, local_subnet, relay_ip, relay_port).items():
        for entry in entries:
            run('iptables', '-w', '2', '-A', chain, *entry)
    existing = run('iptables', '-t', 'nat', '-S')
    if '-N SEALANT-TUNNEL' not in existing:
        run('iptables', '-w', '2', '-t', 'nat', '-N', 'SEALANT-TUNNEL')
    run('iptables', '-w', '2', '-t', 'nat', '-F', 'SEALANT-TUNNEL')
    if '-A POSTROUTING -j SEALANT-TUNNEL' not in existing:
        run('iptables', '-w', '2', '-t', 'nat', '-A', 'POSTROUTING', '-j', 'SEALANT-TUNNEL')
    run('iptables', '-w', '2', '-t', 'nat', '-A', 'SEALANT-TUNNEL', '-s', local_subnet,
        '-d', config['subnet'], '-o', 'wg0', '-j', 'MASQUERADE')
    run('iptables', '-w', '2', '-t', 'nat', '-A', 'SEALANT-TUNNEL', '-s', local_subnet,
        '-d', GATEWAY + '/32', '-o', 'wg0', '-j', 'MASQUERADE')
    run('ip', 'link', 'set', 'wg0', 'mtu', '1380', 'up')
    run('ip', 'route', 'replace', config['subnet'], 'dev', 'wg0', 'src', CLIENT)
    run('ip', 'route', 'replace', GATEWAY + '/32', 'dev', 'wg0', 'src', CLIENT)
    return f'{relay_ip}:{relay_port}'


def rekey_client_in_place(config, existing, resolved_endpoint):
    """Rotate WireGuard keys/keepalive in-place without tearing down wg0, routes or iptables."""
    descriptor = os.memfd_create('wireguard-private', os.MFD_CLOEXEC)
    try:
        os.write(descriptor, (config['privateKey'] + '\n').encode())
        os.lseek(descriptor, 0, os.SEEK_SET)
        wg_args = ['wg', 'set', 'wg0', 'private-key', '/proc/self/fd/' + str(descriptor)]
        if existing['peerKey'] != config['peerKey']:
            wg_args.extend(['peer', existing['peerKey'], 'remove'])
        wg_args.extend([
            'peer', config['peerKey'],
            'endpoint', resolved_endpoint,
            'allowed-ips', f"{config['subnet']},{GATEWAY}/32",
            'persistent-keepalive', str(config['keepaliveSeconds']),
        ])
        run(*wg_args, pass_fds=(descriptor,))
    finally:
        os.close(descriptor)


def check(config):
    reach, local = interface(config)
    if (run('wg', 'show', 'wg0', 'public-key') != config['publicKey']
            or run('wg', 'show', 'wg0', 'peers') != config['peerKey']
            or run('wg', 'show', 'wg0', 'allowed-ips').split() != [config['peerKey'], CLIENT + '/32']
            or run('wg', 'show', 'wg0', 'listen-port') != str(PORT)
            or Path('/proc/sys/net/ipv4/ip_forward').read_text().strip() != '1'
            or Path('/proc/sys/net/ipv6/conf/all/disable_ipv6').read_text().strip() != '1'):
        raise Refusal('gateway-policy-changed')
    verify_iptables_chains(rules(config, reach, local))
    run('iptables', '-t', 'nat', '-C', 'POSTROUTING', '-j', 'SEALANT-TUNNEL')
    if len(run('iptables', '-t', 'nat', '-S', 'SEALANT-TUNNEL').splitlines()) != 2:
        raise Refusal('gateway-policy-changed')
    run('iptables', '-t', 'nat', '-C', 'SEALANT-TUNNEL', '-s', CLIENT + '/32',
        '-d', config['subnet'], '-o', reach, '-j', 'MASQUERADE')


def check_client(saved):
    local_iface, local_ip, local_subnet = client_interface(saved)
    resolved_endpoint = saved.get('resolvedEndpoint') or saved['endpoint']
    relay_ip, relay_port_text = resolved_endpoint.split(':', 1)
    relay_port = int(relay_port_text)
    if relay_ip == local_ip:
        raise Refusal('gateway-policy-changed')
    allowed_tokens = run('wg', 'show', 'wg0', 'allowed-ips').split()
    endpoint_tokens = run('wg', 'show', 'wg0', 'endpoints').split()
    keepalive_tokens = run('wg', 'show', 'wg0', 'persistent-keepalive').split()
    if (run('wg', 'show', 'wg0', 'public-key') != saved['publicKey']
            or run('wg', 'show', 'wg0', 'peers') != saved['peerKey']
            or len(allowed_tokens) != 3
            or allowed_tokens[0] != saved['peerKey']
            or set(allowed_tokens[1:]) != {saved['subnet'], GATEWAY + '/32'}
            or endpoint_tokens != [saved['peerKey'], f'{relay_ip}:{relay_port}']
            or keepalive_tokens != [saved['peerKey'], str(saved['keepaliveSeconds'])]
            or (saved['endpoint'] == UNIX_RELAY_ENDPOINT and run('wg', 'show', 'wg0', 'listen-port') != str(PORT))
            or Path('/proc/sys/net/ipv4/ip_forward').read_text().strip() != '1'
            or Path('/proc/sys/net/ipv6/conf/all/disable_ipv6').read_text().strip() != '1'):
        raise Refusal('gateway-policy-changed')
    wg_routes = json.loads(run('ip', '-j', '-4', 'route', 'show', 'dev', 'wg0'))
    route_dsts = {entry.get('dst') for entry in wg_routes}
    if (saved['subnet'] not in route_dsts
            or (GATEWAY not in route_dsts and (GATEWAY + '/32') not in route_dsts)
            or 'default' in route_dsts
            or '0.0.0.0/0' in route_dsts):
        raise Refusal('gateway-policy-changed')
    verify_iptables_chains(client_rules(saved, local_iface, local_ip, local_subnet, relay_ip, relay_port))
    run('iptables', '-t', 'nat', '-C', 'POSTROUTING', '-j', 'SEALANT-TUNNEL')
    if len(run('iptables', '-t', 'nat', '-S', 'SEALANT-TUNNEL').splitlines()) != 3:
        raise Refusal('gateway-policy-changed')
    run('iptables', '-t', 'nat', '-C', 'SEALANT-TUNNEL', '-s', local_subnet,
        '-d', saved['subnet'], '-o', 'wg0', '-j', 'MASQUERADE')
    run('iptables', '-t', 'nat', '-C', 'SEALANT-TUNNEL', '-s', local_subnet,
        '-d', GATEWAY + '/32', '-o', 'wg0', '-j', 'MASQUERADE')
    return local_iface, local_ip, local_subnet


def latest_handshake_epoch(peer_key):
    tokens = run('wg', 'show', 'wg0', 'latest-handshakes').split()
    if len(tokens) == 2 and tokens[0] == peer_key and tokens[1].isdigit():
        return int(tokens[1])
    return 0


def signal_serve_reload():
    pid_file = ROOT / 'serve.pid'
    if not pid_file.exists():
        return
    try:
        pid = int(pid_file.read_text().strip())
        if pid > 0:
            os.kill(pid, signal.SIGHUP)
    except (OSError, ValueError):
        pass


def write_role_marker(role):
    role_file = ROOT / 'role'
    if role_file.exists():
        if role_file.read_text().strip() != role:
            raise Refusal('gateway-binding-conflict')
        return
    tmp = ROOT / 'role.tmp'
    tmp.write_text(role)
    os.replace(tmp, role_file)


def configure(value):
    config = parse_config(value)
    ROOT.mkdir(mode=0o700, exist_ok=True)
    saved = ROOT / 'ready.json'
    with (ROOT / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if config['format'] == SERVER_FORMAT:
            if saved.exists():
                if json.loads(saved.read_text()) != public(config):
                    raise Refusal('gateway-binding-conflict')
                check(config)
                return {'configured': True}
            write_role_marker('server')
            apply(config)
            check(config)
            temporary = ROOT / 'pending.json'
            temporary.write_text(canonical(public(config)))
            os.replace(temporary, saved)
            return {'configured': True}

        # Always verify submitted privateKey matches publicKey BEFORE any replay fast-path.
        verify_keypair_binding(config)
        if (ROOT / 'role').exists() and (ROOT / 'role').read_text().strip() != 'client':
            raise Refusal('gateway-binding-conflict')
        relay_ip, relay_port = resolve_endpoint(config)
        resolved_endpoint = f'{relay_ip}:{relay_port}'
        desired_saved = {**public(config), 'resolvedEndpoint': resolved_endpoint}
        reload_needed = False

        if saved.exists():
            existing = json.loads(saved.read_text())
            if existing.get('format') != CLIENT_FORMAT or existing.get('binding') != config['binding']:
                raise Refusal('gateway-binding-conflict')
            if existing.get('subnet') != config['subnet']:
                raise Refusal('gateway-binding-conflict')
            if config['keyGeneration'] < existing.get('keyGeneration', 0):
                raise Refusal('stale-key-generation')
            keys_changed = (
                existing.get('publicKey') != config['publicKey']
                or existing.get('peerKey') != config['peerKey']
            )
            if keys_changed and config['keyGeneration'] <= existing.get('keyGeneration', 0):
                raise Refusal('stale-key-generation')
            if existing == desired_saved:
                check_client(existing)
                return {'configured': True}
            reload_needed = (
                existing.get('aliases') != config['aliases']
                or existing.get('endpoint') != config['endpoint']
            )
            endpoint_unchanged = (
                existing.get('endpoint') == config['endpoint']
                and existing.get('resolvedEndpoint') == resolved_endpoint
            )
            keepalive_unchanged = existing.get('keepaliveSeconds') == config['keepaliveSeconds']
            if endpoint_unchanged and not keys_changed and keepalive_unchanged:
                # Alias-only update: keep wg0, routes, iptables, and active TCP connections untouched.
                check_client(existing)
                temporary = ROOT / 'pending.json'
                temporary.write_text(canonical(desired_saved))
                os.replace(temporary, saved)
                if reload_needed:
                    dns_ready = ROOT / 'dns-ready.json'
                    if dns_ready.exists():
                        dns_ready.unlink()
                    signal_serve_reload()
                return {'configured': True}
            if endpoint_unchanged and Path('/sys/class/net/wg0').exists():
                # In-place key/keepalive rotation without dropping wg0 or rewriting iptables.
                check_client(existing)
                rekey_client_in_place(config, existing, resolved_endpoint)
                check_client(desired_saved)
                temporary = ROOT / 'pending.json'
                temporary.write_text(canonical(desired_saved))
                os.replace(temporary, saved)
                if reload_needed:
                    dns_ready = ROOT / 'dns-ready.json'
                    if dns_ready.exists():
                        dns_ready.unlink()
                    signal_serve_reload()
                return {'configured': True}

        resolved_endpoint = apply_client(config)
        persisted = {**public(config), 'resolvedEndpoint': resolved_endpoint}
        check_client(persisted)
        write_role_marker('client')
        temporary = ROOT / 'pending.json'
        temporary.write_text(canonical(persisted))
        os.replace(temporary, saved)
        if reload_needed:
            dns_ready = ROOT / 'dns-ready.json'
            if dns_ready.exists():
                dns_ready.unlink()
            signal_serve_reload()
        return {'configured': True}


def parse_dns_question(packet):
    """Parse an RFC 1035 single-question DNS query; returns (qname_lower, qtype, qclass, qend) or None."""
    if len(packet) < 12:
        return None
    _, flags, qdcount, _, _, _ = struct.unpack('!HHHHHH', packet[:12])
    if (flags & 0x8000) != 0 or qdcount != 1:
        return None
    offset = 12
    labels = []
    total_len = 0
    while offset < len(packet):
        length = packet[offset]
        offset += 1
        if length == 0:
            break
        if (length & 0xc0) != 0 or length > 63 or offset + length > len(packet):
            return None
        total_len += length + 1
        if total_len > 255:
            return None
        try:
            label = packet[offset:offset + length].decode('ascii').lower()
        except UnicodeDecodeError:
            return None
        labels.append(label)
        offset += length
    else:
        return None
    if offset + 4 > len(packet):
        return None
    qtype, qclass = struct.unpack('!HH', packet[offset:offset + 4])
    return '.'.join(labels), qtype, qclass, offset + 4


def select_dns_upstream(qname, aliases):
    """Exact-name split DNS: never suffix-match aliases or sealant.gateway.invalid."""
    if qname == 'sealant.client.invalid':
        return 'local'
    if qname == 'sealant.gateway.invalid' or qname in aliases:
        return GATEWAY
    return DOCKER_DNS


def build_dns_error(packet, rcode):
    if len(packet) < 12:
        return None
    txid, flags = struct.unpack('!HH', packet[:4])
    rd = flags & 0x0100
    resp_flags = 0x8000 | rd | 0x0080 | (rcode & 0x0f)
    return struct.pack('!HHHHHH', txid, resp_flags, 0, 0, 0, 0)


def build_local_dns_answer(packet, qtype, qclass, qend, answer_ip):
    txid, flags = struct.unpack('!HH', packet[:4])
    rd = flags & 0x0100
    resp_flags = 0x8000 | rd | 0x0080
    question = packet[12:qend]
    if qclass == 1 and qtype == 1:
        header = struct.pack('!HHHHHH', txid, resp_flags, 1, 1, 0, 0)
        answer = struct.pack('!HHHLH', 0xc00c, 1, 1, 0, 4) + socket.inet_aton(answer_ip)
        return header + question + answer
    header = struct.pack('!HHHHHH', txid, resp_flags, 1, 0, 0, 0)
    return header + question


def recv_exact(connection, size):
    data = bytearray()
    while len(data) < size:
        part = connection.recv(size - len(data))
        if not part:
            return None
        data.extend(part)
    return bytes(data)


def forward_dns_packet(packet, is_tcp, local_ip, aliases):
    parsed = parse_dns_question(packet)
    if parsed is None:
        return build_dns_error(packet, 1)
    qname, qtype, qclass, qend = parsed
    target = select_dns_upstream(qname, aliases)
    if target == 'local':
        return build_local_dns_answer(packet, qtype, qclass, qend, local_ip)
    kind = socket.SOCK_STREAM if is_tcp else socket.SOCK_DGRAM
    try:
        with socket.socket(socket.AF_INET, kind) as upstream:
            upstream.settimeout(DNS_UPSTREAM_TIMEOUT)
            if target == GATEWAY:
                # Bind strictly to wg0's tunnel IP so tunnel queries fail closed if wg0 is absent.
                upstream.bind((CLIENT, 0))
            upstream.connect((target, 53))
            if is_tcp:
                upstream.sendall(struct.pack('!H', len(packet)) + packet)
                header = recv_exact(upstream, 2)
                if header is None:
                    return build_dns_error(packet, 2)
                reply_len = struct.unpack('!H', header)[0]
                if reply_len < 12:
                    return build_dns_error(packet, 2)
                reply = recv_exact(upstream, reply_len)
                return reply if reply is not None else build_dns_error(packet, 2)
            upstream.sendall(packet)
            reply = upstream.recv(4096)
            return reply if len(reply) >= 12 else build_dns_error(packet, 2)
    except OSError:
        return build_dns_error(packet, 2)


def dns_check_target(target_ip, labels, expected_ip, timeout=1):
    question = b''.join(bytes([len(label)]) + label.encode() for label in labels) + b'\0' + struct.pack('!HH', 1, 1)
    query = struct.pack('!HHHHHH', 123, 0x100, 1, 0, 0, 0) + question
    for kind in (socket.SOCK_DGRAM, socket.SOCK_STREAM):
        with socket.socket(socket.AF_INET, kind) as connection:
            connection.settimeout(timeout)
            connection.connect((target_ip, 53))
            connection.sendall(query if kind == socket.SOCK_DGRAM else struct.pack('!H', len(query)) + query)
            if kind == socket.SOCK_DGRAM:
                answer = connection.recv(4096)
            else:
                header = recv_exact(connection, 2)
                if header is None:
                    raise Refusal('gateway-dns-unavailable')
                answer = recv_exact(connection, struct.unpack('!H', header)[0])
                if answer is None:
                    raise Refusal('gateway-dns-unavailable')
            if len(answer) < 12:
                raise Refusal('gateway-dns-unavailable')
            identity, flags, questions, answers, _, _ = struct.unpack('!HHHHHH', answer[:12])
            if identity != 123 or flags & 0x800f != 0x8000 or questions != 1 or answers != 1 or answer[-4:] != socket.inet_aton(expected_ip):
                raise Refusal('gateway-dns-unavailable')


def dns_check():
    dns_check_target(GATEWAY, ('sealant', 'gateway', 'invalid'), GATEWAY)


def status():
    value = json.loads((ROOT / 'ready.json').read_text())
    if value.get('format') == CLIENT_FORMAT:
        _, local_ip, _ = check_client(value)
        dns_ready = ROOT / 'dns-ready.json'
        expected_dns_state = {'aliases': value['aliases'], 'endpoint': value['endpoint']}
        if not dns_ready.exists() or json.loads(dns_ready.read_text()) != expected_dns_state:
            raise Refusal('gateway-dns-unavailable')
        dns_check_target(local_ip, ('sealant', 'client', 'invalid'), local_ip)
        handshake = latest_handshake_epoch(value['peerKey'])
        handshake_age = max(0, int(time.time()) - handshake) if handshake > 0 else None
        return {
            'format': 'sealant-resource-client-status-v1',
            'config': value,
            'gateway': GATEWAY,
            'client': CLIENT,
            'localIp': local_ip,
            'dns': 'udp-and-tcp',
            'peerHandshake': 'verified' if handshake > 0 else 'unverified',
            'latestHandshakeEpoch': handshake,
            'latestHandshakeAgeSeconds': handshake_age,
        }
    check(value)
    dns_check()
    return {'format': 'sealant-resource-gateway-status-v1', 'config': value,
            'gateway': GATEWAY, 'client': CLIENT, 'dns': 'udp-and-tcp', 'peerHandshake': 'unverified'}


def teardown():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    saved = ROOT / 'ready.json'
    role_file = ROOT / 'role'
    with (ROOT / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if saved.exists():
            if json.loads(saved.read_text()).get('format') != CLIENT_FORMAT:
                raise Refusal('gateway-binding-conflict')
        else:
            # Require positive client ownership so teardown never touches an uninitialized or Boat server container.
            if role_file.exists() and role_file.read_text().strip() == 'client':
                return {'tornDown': True}
            raise Refusal('gateway-binding-conflict')
        if Path('/sys/class/net/wg0').exists():
            run('ip', 'link', 'del', 'wg0')
        for chain in ('INPUT', 'OUTPUT', 'FORWARD'):
            run('iptables', '-w', '2', '-P', chain, 'DROP')
            run('iptables', '-w', '2', '-F', chain)
        existing_nat = run('iptables', '-t', 'nat', '-S')
        if '-N SEALANT-TUNNEL' in existing_nat:
            run('iptables', '-w', '2', '-t', 'nat', '-F', 'SEALANT-TUNNEL')
        for path in (saved, ROOT / 'dns-ready.json'):
            if path.exists():
                path.unlink()
        pid_file = ROOT / 'serve.pid'
        if pid_file.exists():
            try:
                pid = int(pid_file.read_text().strip())
                if pid > 0:
                    os.kill(pid, signal.SIGTERM)
            except (OSError, ValueError):
                pass
        return {'tornDown': True}


def apply_workspace_routes(value):
    # Refuse running route setup inside an initialized gateway container.
    if (ROOT / 'ready.json').exists() or (ROOT / 'role').exists() or Path('/sys/class/net/wg0').exists():
        raise Refusal('gateway-binding-conflict')
    config = parse_route_config(value)
    gateway = ipaddress.IPv4Address(config['gateway'])
    reach = ipaddress.ip_network(config['subnet'])
    matches = []
    for item in json.loads(run('ip', '-j', '-4', 'addr', 'show')):
        ifname = item.get('ifname', '')
        if ifname in ('lo', 'wg0'):
            continue
        for address in item.get('addr_info', []):
            local_ip = address['local']
            local_net = ipaddress.ip_network(f"{local_ip}/{address['prefixlen']}", strict=False)
            if (gateway in local_net and local_ip != config['gateway']
                    and is_private_ipv4_network(local_net)
                    and not local_net.overlaps(reach)
                    and not local_net.overlaps(TUNNEL)):
                matches.append(ifname)
    if len(matches) != 1 or not re.fullmatch(r'[a-zA-Z0-9_-]{1,15}', matches[0]):
        raise Refusal('workspace-route-interface-unavailable')
    ifname = matches[0]
    run('ip', 'route', 'replace', config['subnet'], 'via', config['gateway'], 'dev', ifname)
    run('ip', 'route', 'replace', GATEWAY + '/32', 'via', config['gateway'], 'dev', ifname)
    routes = json.loads(run('ip', '-j', '-4', 'route', 'show'))
    has_reach = any(
        entry.get('dst') == config['subnet'] and entry.get('gateway') == config['gateway'] and entry.get('dev') == ifname
        for entry in routes
    )
    has_dns = any(
        entry.get('dst') in (GATEWAY, GATEWAY + '/32') and entry.get('gateway') == config['gateway'] and entry.get('dev') == ifname
        for entry in routes
    )
    if not (has_reach and has_dns):
        raise Refusal('workspace-route-verification-failed')
    return {'routed': True, 'gateway': config['gateway'], 'subnet': config['subnet'], 'dns': GATEWAY + '/32'}


def run_unix_relay_once(stop_event):
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    udp.bind((RELAY_LOOPBACK_IP, RELAY_LOOPBACK_PORT))
    udp.setblocking(False)
    try:
        while not stop_event.is_set():
            try:
                sock_stat = os.lstat(UNIX_RELAY_PATH)
                if not stat.S_ISSOCK(sock_stat.st_mode):
                    stop_event.wait(0.1)
                    continue
            except OSError:
                stop_event.wait(0.1)
                continue
            unix_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                unix_sock.settimeout(1.0)
                unix_sock.connect(UNIX_RELAY_PATH)
                unix_sock.setblocking(False)
            except OSError:
                unix_sock.close()
                stop_event.wait(0.1)
                continue

            selector = selectors.DefaultSelector()
            selector.register(udp, selectors.EVENT_READ, 'udp')
            selector.register(unix_sock, selectors.EVENT_READ, 'unix')
            rx_buf = bytearray()
            tx_queue = deque()
            tx_current = memoryview(b'')
            try:
                while not stop_event.is_set():
                    want_write = bool(tx_current) or bool(tx_queue)
                    events = selectors.EVENT_READ | (selectors.EVENT_WRITE if want_write else 0)
                    selector.modify(unix_sock, events, 'unix')
                    ready = selector.select(timeout=0.2)
                    for key_obj, mask in ready:
                        if key_obj.data == 'udp' and (mask & selectors.EVENT_READ):
                            while True:
                                try:
                                    packet, addr = udp.recvfrom(65535)
                                except BlockingIOError:
                                    break
                                if addr != (RELAY_LOOPBACK_IP, PORT) or not (1 <= len(packet) <= 65535):
                                    continue
                                if len(tx_queue) >= RELAY_MAX_QUEUE:
                                    tx_queue.popleft()
                                tx_queue.append(struct.pack('!H', len(packet)) + packet)
                        elif key_obj.data == 'unix':
                            if mask & selectors.EVENT_READ:
                                try:
                                    chunk = unix_sock.recv(65536)
                                except BlockingIOError:
                                    chunk = None
                                if chunk == b'':
                                    raise OSError('relay-eof')
                                if chunk:
                                    rx_buf.extend(chunk)
                                    while len(rx_buf) >= 2:
                                        frame_len = struct.unpack('!H', rx_buf[:2])[0]
                                        if frame_len == 0:
                                            raise OSError('invalid-frame')
                                        if len(rx_buf) < 2 + frame_len:
                                            break
                                        payload = bytes(rx_buf[2:2 + frame_len])
                                        del rx_buf[:2 + frame_len]
                                        try:
                                            udp.sendto(payload, (RELAY_LOOPBACK_IP, PORT))
                                        except OSError:
                                            pass
                            if mask & selectors.EVENT_WRITE:
                                while True:
                                    if not tx_current:
                                        if not tx_queue:
                                            break
                                        tx_current = memoryview(tx_queue.popleft())
                                    try:
                                        sent = unix_sock.send(tx_current)
                                    except BlockingIOError:
                                        break
                                    if sent == 0:
                                        raise OSError('relay-eof')
                                    tx_current = tx_current[sent:]
            except OSError:
                pass
            finally:
                selector.close()
                unix_sock.close()
            if not stop_event.is_set():
                stop_event.wait(0.1)
    finally:
        udp.close()


def run_unix_relay(stop_event):
    while not stop_event.is_set():
        try:
            run_unix_relay_once(stop_event)
        except Exception:
            if stop_event.is_set():
                break
            sys.stderr.write('relay-restarting\n')
            sys.stderr.flush()
            stop_event.wait(0.25)


class ClientSplitDnsServer:
    """Exact-QNAME UDP+TCP split-DNS forwarder with zero-downtime live alias reload."""

    def __init__(self, local_ip, initial_aliases):
        self.local_ip = local_ip
        self._aliases = frozenset(initial_aliases)
        self._stop = threading.Event()
        self._pool = ThreadPoolExecutor(max_workers=DNS_MAX_WORKERS)
        self._udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._udp.bind((local_ip, 53))
        self._udp.settimeout(0.25)
        self._tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._tcp.bind((local_ip, 53))
        self._tcp.listen(64)
        self._tcp.settimeout(0.25)
        self._udp_thread = threading.Thread(target=self._serve_udp, daemon=True)
        self._tcp_thread = threading.Thread(target=self._serve_tcp, daemon=True)

    def start(self):
        self._udp_thread.start()
        self._tcp_thread.start()

    def update_aliases(self, aliases):
        self._aliases = frozenset(aliases)

    def _handle_udp(self, packet, addr):
        reply = forward_dns_packet(packet, False, self.local_ip, self._aliases)
        if reply is not None:
            try:
                self._udp.sendto(reply, addr)
            except OSError:
                pass

    def _serve_udp(self):
        while not self._stop.is_set():
            try:
                packet, addr = self._udp.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                if self._stop.is_set():
                    break
                continue
            try:
                self._pool.submit(self._handle_udp, packet, addr)
            except RuntimeError:
                break

    def _handle_tcp(self, conn):
        try:
            conn.settimeout(DNS_UPSTREAM_TIMEOUT)
            while not self._stop.is_set():
                header = recv_exact(conn, 2)
                if header is None:
                    break
                size = struct.unpack('!H', header)[0]
                if size < 12 or size > 65535:
                    break
                packet = recv_exact(conn, size)
                if packet is None:
                    break
                reply = forward_dns_packet(packet, True, self.local_ip, self._aliases)
                if reply is None:
                    break
                conn.sendall(struct.pack('!H', len(reply)) + reply)
        except OSError:
            pass
        finally:
            conn.close()

    def _serve_tcp(self):
        while not self._stop.is_set():
            try:
                conn, _ = self._tcp.accept()
            except socket.timeout:
                continue
            except OSError:
                if self._stop.is_set():
                    break
                continue
            try:
                self._pool.submit(self._handle_tcp, conn)
            except RuntimeError:
                conn.close()
                break

    def close(self):
        self._stop.set()
        try:
            self._udp.close()
        except OSError:
            pass
        try:
            self._tcp.close()
        except OSError:
            pass
        self._udp_thread.join(timeout=2)
        self._tcp_thread.join(timeout=2)
        self._pool.shutdown(wait=False, cancel_futures=True)


def serve_client():
    pid_tmp = ROOT / 'serve.pid.tmp'
    pid_file = ROOT / 'serve.pid'
    pid_tmp.write_text(str(os.getpid()))
    os.replace(pid_tmp, pid_file)
    stop_event = threading.Event()
    reload_event = threading.Event()
    relay_stop = None
    relay_thread = None
    dns_server = None

    def stop_relay():
        nonlocal relay_stop, relay_thread
        if relay_stop is not None:
            relay_stop.set()
        if relay_thread is not None:
            relay_thread.join(timeout=2)
        relay_stop = None
        relay_thread = None

    def ensure_relay(needed):
        nonlocal relay_stop, relay_thread
        if needed and (relay_thread is None or not relay_thread.is_alive()):
            relay_stop = threading.Event()
            relay_thread = threading.Thread(target=run_unix_relay, args=(relay_stop,), daemon=True)
            relay_thread.start()
        elif not needed and relay_thread is not None:
            stop_relay()

    def on_stop(*_):
        stop_event.set()
        reload_event.set()

    def on_reload(*_):
        reload_event.set()

    signal.signal(signal.SIGTERM, on_stop)
    signal.signal(signal.SIGINT, on_stop)
    signal.signal(signal.SIGHUP, on_reload)

    dns_ready = ROOT / 'dns-ready.json'
    try:
        while not stop_event.is_set():
            reload_event.clear()
            saved_path = ROOT / 'ready.json'
            if not saved_path.exists():
                raise SystemExit(0)
            saved = json.loads(saved_path.read_text())
            ensure_relay(saved.get('endpoint') == UNIX_RELAY_ENDPOINT)
            _, local_ip, _ = client_interface(saved)
            if dns_server is None:
                dns_server = ClientSplitDnsServer(local_ip, saved['aliases'])
                dns_server.start()
            else:
                dns_server.update_aliases(saved['aliases'])
            dns_tmp = ROOT / 'dns-ready.json.tmp'
            dns_tmp.write_text(canonical({'aliases': saved['aliases'], 'endpoint': saved['endpoint']}))
            os.replace(dns_tmp, dns_ready)
            while not stop_event.is_set() and not reload_event.is_set():
                if not saved_path.exists():
                    raise SystemExit(0)
                if saved.get('endpoint') == UNIX_RELAY_ENDPOINT:
                    ensure_relay(True)
                reload_event.wait(0.5)
        raise SystemExit(0)
    finally:
        if dns_server is not None:
            dns_server.close()
        stop_relay()
        if dns_ready.exists():
            dns_ready.unlink()
        if pid_file.exists():
            pid_file.unlink()


def serve():
    ROOT.mkdir(mode=0o700, exist_ok=True)
    while not (ROOT / 'ready.json').exists():
        time.sleep(0.05)
    saved = json.loads((ROOT / 'ready.json').read_text())
    if saved.get('format') == CLIENT_FORMAT:
        serve_client()
        return
    # No privilege-changing capabilities: stay root inside this restricted namespace.
    child = subprocess.Popen(['dnsmasq', '--no-daemon', '--no-resolv', '--no-hosts', '--cache-size=0',
                              '--bind-interfaces', '--interface=wg0', '--listen-address=' + GATEWAY,
                              '--server=127.0.0.11', '--address=/sealant.gateway.invalid/' + GATEWAY,
                              '--user=root', '--group=root', '--pid-file=', '--log-facility=-'])
    def stop(*_):
        child.terminate()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    raise SystemExit(child.wait())


def main():
    os.umask(0o077)
    try:
        action = sys.argv[1]
        if action == 'serve':
            serve()
        elif action == 'configure':
            raw = sys.stdin.buffer.read(8193)
            if len(raw) > 8192:
                raise Refusal('oversized-config')
            print(canonical(configure(json.loads(raw))))
        elif action == 'status':
            print(canonical(status()))
        elif action == 'teardown':
            print(canonical(teardown()))
        elif action == 'route':
            raw = sys.stdin.buffer.read(8193)
            if len(raw) > 8192:
                raise Refusal('oversized-config')
            print(canonical(apply_workspace_routes(json.loads(raw))))
        else:
            raise Refusal('unknown-operation')
    except Refusal as error:
        code = error.args[0] if error.args and isinstance(error.args[0], str) else 'refused'
        print(canonical({'error': 'resource-gateway-unavailable', 'reason': code}))
        raise SystemExit(1)
    except Exception:
        # Never echo argv, stdin, subprocess stderr or a key in an error.
        print('{"error":"resource-gateway-unavailable"}')
        raise SystemExit(1)


if __name__ == '__main__':
    main()
