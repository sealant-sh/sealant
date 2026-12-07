import base64
import importlib.util
import ipaddress
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('gateway', Path(__file__).with_name('gateway.py'))
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class GatewayPolicyTests(unittest.TestCase):
    def config(self):
        return {'format': 'sealant-resource-tunnel-v1', 'binding': 'a' * 64,
                'privateKey': base64.b64encode(bytes(range(32))).decode(),
                'publicKey': base64.b64encode(bytes(range(1, 33))).decode(),
                'peerKey': base64.b64encode(bytes(range(2, 34))).decode(),
                'subnet': '10.250.1.0/27', 'bridge': '10.250.1.1'}

    def client_config(self):
        return {
            'format': 'sealant-node-resource-tunnel-client-v1',
            'binding': 'b' * 64,
            'keyGeneration': 1,
            'privateKey': base64.b64encode(bytes(range(32))).decode(),
            'publicKey': base64.b64encode(bytes(range(1, 33))).decode(),
            'peerKey': base64.b64encode(bytes(range(2, 34))).decode(),
            'subnet': '10.250.1.0/27',
            'endpoint': '172.28.0.1:41234',
            'keepaliveSeconds': 25,
            'aliases': ['redis', 'db', 'db'],
        }

    def test_public_receipt_excludes_the_private_key(self):
        config = gateway.parse_config(self.config())
        self.assertNotIn('privateKey', gateway.public(config))
        self.assertNotIn(config['privateKey'], gateway.canonical(gateway.public(config)))

    def test_only_private_canonical_reach_networks_are_accepted(self):
        for n in range(1, 100):
            subnet = f'10.250.{n}.0/27'
            config = gateway.parse_config({**self.config(), 'subnet': subnet, 'bridge': f'10.250.{n}.1'})
            self.assertEqual(config['subnet'], subnet)
        for subnet, bridge in [('8.8.8.0/27', '8.8.8.1'), ('10.250.1.1/27', '10.250.1.1'),
                               ('10.250.1.0/24', '10.250.1.1'), ('::/27', '::1'),
                               ('127.0.0.0/27', '127.0.0.1'), ('169.254.1.0/27', '169.254.1.1'),
                               ('10.250.1.0/27', '10.250.2.1')]:
            with self.subTest(subnet=subnet), self.assertRaises(ValueError):
                gateway.parse_config({**self.config(), 'subnet': subnet, 'bridge': bridge})

    def test_malformed_and_zero_keys_refuse(self):
        for value in ('', 'secret', 'A' * 43 + '=', base64.b64encode(b'x' * 31).decode()):
            with self.subTest(value=value), self.assertRaises(ValueError):
                gateway.parse_config({**self.config(), 'peerKey': value})

    def test_forwarding_is_confined_to_the_one_reach_interface_and_peer(self):
        config = gateway.parse_config(self.config())
        rules = gateway.rules(config, 'eth1', '10.250.1.2')
        allowed = [rule for rule in rules['FORWARD'] if rule[-1] == 'ACCEPT']
        self.assertEqual(len(allowed), 2)
        self.assertIn(['-i', 'wg0', '-o', 'eth1', '-s', gateway.CLIENT + '/32', '-d', config['subnet'], '-j', 'ACCEPT'], allowed)
        self.assertTrue(all('RELATED,ESTABLISHED' in rule for rule in allowed if rule[1] != 'wg0'))
        for address in (config['bridge'], '10.250.1.2'):
            self.assertIn(['-i', 'wg0', '-d', address + '/32', '-j', 'REJECT'], rules['FORWARD'])
        self.assertTrue(ipaddress.ip_address(gateway.CLIENT) not in ipaddress.ip_network(config['subnet']))

    def test_client_config_validates_and_strips_private_key(self):
        parsed = gateway.parse_config(self.client_config())
        self.assertEqual(parsed['aliases'], ['db', 'redis'])
        self.assertNotIn('privateKey', gateway.public(parsed))
        self.assertNotIn(parsed['privateKey'], gateway.canonical(gateway.public(parsed)))
        docker_host = gateway.parse_config({**self.client_config(), 'endpoint': 'host.docker.internal:51820'})
        self.assertEqual(docker_host['endpoint'], 'host.docker.internal:51820')
        unix_relay = gateway.parse_config({**self.client_config(), 'endpoint': gateway.UNIX_RELAY_ENDPOINT})
        self.assertEqual(unix_relay['endpoint'], gateway.UNIX_RELAY_ENDPOINT)
        self.assertEqual(
            gateway.resolve_endpoint(unix_relay),
            (gateway.RELAY_LOOPBACK_IP, gateway.RELAY_LOOPBACK_PORT),
        )
        unix_rules = gateway.client_rules(
            unix_relay, 'eth0', '172.28.0.2', '172.28.0.0/24', gateway.RELAY_LOOPBACK_IP, gateway.RELAY_LOOPBACK_PORT
        )
        self.assertFalse(any('--sport' in rule for rule in unix_rules['INPUT']))
        self.assertFalse(any('--dport' in rule and '51821' in rule for rule in unix_rules['OUTPUT']))

    def test_client_config_refuses_unsafe_endpoints_keys_and_aliases(self):
        base = self.client_config()
        bad_cases = [
            {'endpoint': '8.8.8.8:51820'},
            {'endpoint': '127.0.0.1:51820'},
            {'endpoint': '127.0.0.1:51821'},
            {'endpoint': 'unix:/tmp/evil.sock'},
            {'endpoint': 'unix:/run/sealant-relay/../etc/passwd'},
            {'endpoint': '169.254.169.254:80'},
            {'endpoint': '100.127.255.253:51820'},
            {'endpoint': '10.250.1.5:51820'},
            {'endpoint': '172.28.0.1:0'},
            {'endpoint': '172.28.0.1:051820'},
            {'endpoint': '172.28.0.1:70000'},
            {'endpoint': 'evil.example.com:51820'},
            {'keyGeneration': 0},
            {'keyGeneration': True},
            {'keepaliveSeconds': 0},
            {'keepaliveSeconds': 301},
            {'keepaliveSeconds': True},
            {'peerKey': base['publicKey']},
            {'aliases': ['db.evil']},
            {'aliases': ['--server=/evil/1.2.3.4']},
            {'aliases': ['DB']},
            {'aliases': ['invalid']},
            {'aliases': [f'a{i}' for i in range(65)]},
            {'subnet': '0.0.0.0/0'},
            {'subnet': '10.250.1.0/24'},
        ]
        for patch in bad_cases:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                gateway.parse_config({**base, **patch})

    def test_client_rules_enforce_narrow_outbound_and_unidirectional_initiation(self):
        config = gateway.parse_config(self.client_config())
        rules = gateway.client_rules(config, 'eth0', '172.28.0.2', '172.28.0.0/24', '172.28.0.1', 41234)
        self.assertFalse(any('-i' in rule and 'wg0' in rule for rule in rules['INPUT']))
        forward_accepts = [rule for rule in rules['FORWARD'] if rule[-1] == 'ACCEPT']
        self.assertEqual(len(forward_accepts), 4)
        self.assertIn(
            ['-i', 'eth0', '-o', 'wg0', '-s', '172.28.0.0/24', '-d', config['subnet'], '-j', 'ACCEPT'],
            forward_accepts,
        )
        self.assertIn(
            ['-i', 'eth0', '-o', 'wg0', '-s', '172.28.0.0/24', '-d', gateway.GATEWAY + '/32', '-p', 'udp', '--dport', '53', '-j', 'ACCEPT'],
            forward_accepts,
        )
        self.assertIn(
            ['-i', 'eth0', '-o', 'wg0', '-s', '172.28.0.0/24', '-d', gateway.GATEWAY + '/32', '-p', 'tcp', '--dport', '53', '-j', 'ACCEPT'],
            forward_accepts,
        )
        self.assertIn(
            ['-i', 'wg0', '-o', 'eth0', '-d', '172.28.0.0/24', '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'ACCEPT'],
            forward_accepts,
        )
        self.assertFalse(any('0.0.0.0/0' in rule for chain in rules.values() for rule in chain))
        self.assertIn(
            ['-o', 'eth0', '-d', '172.28.0.1/32', '-p', 'udp', '--dport', '41234', '-j', 'ACCEPT'],
            rules['OUTPUT'],
        )

    def test_client_dnsmasq_command_scopes_split_dns_to_validated_aliases(self):
        config = gateway.parse_config(self.client_config())
        command = gateway.client_dnsmasq_command(config, 'eth0', '172.28.0.2')
        self.assertIn('--interface=eth0', command)
        self.assertIn('--listen-address=172.28.0.2', command)
        self.assertIn('--server=127.0.0.11', command)
        self.assertIn(f'--server=/db/{gateway.GATEWAY}', command)
        self.assertIn(f'--server=/redis/{gateway.GATEWAY}', command)
        self.assertIn(f'--server=/sealant.gateway.invalid/{gateway.GATEWAY}', command)
        self.assertIn('--address=/sealant.client.invalid/172.28.0.2', command)

    def test_route_config_validates_private_gateway_and_reach_subnet(self):
        parsed = gateway.parse_route_config({
            'format': 'sealant-node-workspace-route-v1',
            'gateway': '172.28.0.2',
            'subnet': '10.250.1.0/27',
        })
        self.assertEqual(parsed['gateway'], '172.28.0.2')
        self.assertEqual(parsed['subnet'], '10.250.1.0/27')
        for bad in (
            {'format': 'sealant-node-workspace-route-v1', 'gateway': '127.0.0.1', 'subnet': '10.250.1.0/27'},
            {'format': 'sealant-node-workspace-route-v1', 'gateway': '8.8.8.8', 'subnet': '10.250.1.0/27'},
            {'format': 'sealant-node-workspace-route-v1', 'gateway': '10.250.1.2', 'subnet': '10.250.1.0/27'},
            {'format': 'sealant-node-workspace-route-v1', 'gateway': '100.127.255.253', 'subnet': '10.250.1.0/27'},
            {'format': 'sealant-node-workspace-route-v1', 'gateway': '172.28.0.2', 'subnet': '0.0.0.0/0'},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                gateway.parse_route_config(bad)

    def test_server_dnsmasq_fault_injection_seam_remains_unique(self):
        source = Path(__file__).with_name('gateway.py').read_text()
        self.assertEqual(source.count("    child = subprocess.Popen(['dnsmasq'"), 1)


if __name__ == '__main__':
    unittest.main()
