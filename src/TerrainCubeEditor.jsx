import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';

const TerrainCubeEditor = () => {
  const containerRef = useRef(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    if (mountedRef.current) return;
    mountedRef.current = true;

    const container = containerRef.current;
    if (!container) return;

    // Scene setup
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0c0c0c);

    const camera = new THREE.PerspectiveCamera(
      60,
      container.clientWidth / container.clientHeight,
      0.1,
      1000
    );
    camera.position.set(15, 12, 15);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance'
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);

    // Check WebGL2 support
    if (!renderer.capabilities.isWebGL2) {
      container.innerHTML = '<div style="color:white;padding:20px;">WebGL2 not supported</div>';
      return;
    }

    // Custom orbit controls
    let isDragging = false;
    let isRightDrag = false;
    let previousMousePosition = { x: 0, y: 0 };
    let cameraRotation = { theta: Math.PI / 4, phi: Math.PI / 4 };
    let cameraDistance = 25;

    function updateCameraPosition() {
      camera.position.x = cameraDistance * Math.sin(cameraRotation.phi) * Math.cos(cameraRotation.theta);
      camera.position.y = cameraDistance * Math.cos(cameraRotation.phi);
      camera.position.z = cameraDistance * Math.sin(cameraRotation.phi) * Math.sin(cameraRotation.theta);
      camera.lookAt(0, 0, 0);
    }
    updateCameraPosition();

    // Parameters
    const params = {
      brushRadius: 0.06,
      brushStrength: 2.0,
      maxDeltaClamp: 6,
      waterLevel: 0.0,
      terrainHeightScale: 2.0,
      rainIntensity: 0.0,
      windStrength: 0.0,
      windDirection: { x: 0, y: 1 }, // N by default
      windSlopeFactor: 0.05,
      timeOfDay: 0.5, // 0 = sunrise, 0.5 = noon, 1 = sunset
      reset: () => resetHeightField()
    };

    // Sun position and lighting
    const SUN_DISTANCE = 30;

    const sunLight = new THREE.DirectionalLight(0xffffff, 1.5);
    sunLight.castShadow = false; // We'll do shadows in shader
    scene.add(sunLight);

    const ambientLight = new THREE.AmbientLight(0x606080, 0.6);
    scene.add(ambientLight);

    // Sun visual representation - bright sphere
    const sunGeometry = new THREE.SphereGeometry(0.8, 32, 32);
    const sunMaterial = new THREE.MeshBasicMaterial({
      color: 0xffff00,
      transparent: false
    });
    const sunMesh = new THREE.Mesh(sunGeometry, sunMaterial);
    scene.add(sunMesh);

    function updateSunPosition(timeOfDay) {
      // timeOfDay ∈ [0, 1]
      // azimuth: 0 = East, π/2 = South, π = West, 3π/2 = North
      const azimuth = timeOfDay * Math.PI * 2.0;

      // elevation: Lower arc - max elevation is 45° instead of 90°
      const maxElevation = Math.PI / 4; // 45 degrees
      const elevation = Math.sin(timeOfDay * Math.PI) * maxElevation;

      // Convert spherical to Cartesian
      const sunX = Math.cos(azimuth) * Math.cos(elevation) * SUN_DISTANCE;
      const sunY = Math.sin(elevation) * SUN_DISTANCE;
      const sunZ = Math.sin(azimuth) * Math.cos(elevation) * SUN_DISTANCE;

      sunMesh.position.set(sunX, sunY, sunZ);
      sunLight.position.set(sunX, sunY, sunZ);
      sunLight.target.position.set(0, 0, 0);

      // Update sun color and intensity based on elevation
      const elevationNorm = Math.sin(elevation); // 0 at horizon, 1 at max height

      let sunColor, lightIntensity;

      if (elevationNorm < 0.2) {
        // Sunrise/Sunset: warm orange/red
        const warmFactor = elevationNorm / 0.2;
        sunColor = new THREE.Color().setRGB(
          1.0,
          0.6 + warmFactor * 0.3,
          0.3 + warmFactor * 0.4
        );
        lightIntensity = 0.8 + warmFactor * 0.4;
      } else if (elevationNorm < 0.5) {
        // Morning/Evening: soft yellow
        const t = (elevationNorm - 0.2) / 0.3;
        sunColor = new THREE.Color().setRGB(
          1.0,
          0.9 + t * 0.08,
          0.7 + t * 0.25
        );
        lightIntensity = 1.2 + t * 0.3;
      } else {
        // Noon: bright white
        sunColor = new THREE.Color(0xffffff);
        lightIntensity = 1.5 + (elevationNorm - 0.5) * 0.5;
      }

      sunMaterial.color.copy(sunColor);
      sunLight.color.copy(sunColor);
      sunLight.intensity = lightIntensity;

      // Update ambient based on sun height
      const ambientIntensity = 0.5 + elevationNorm * 0.3;
      ambientLight.intensity = ambientIntensity;

      // Sky color - brighter
      const skyBrightness = 0.08 + elevationNorm * 0.08;
      scene.background = new THREE.Color(skyBrightness, skyBrightness, skyBrightness + 0.03);
    }

    // Wind direction state
    let windDirectionName = 'N';
    let windDirectionSelected = false;
    let showWindSelector = false;

    // Height field FBO (ping-pong)
    const heightRes = 512;
    let currentFBO = 0;
    const heightFBOs = [
      new THREE.WebGLRenderTarget(heightRes, heightRes, {
        type: THREE.FloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter
      }),
      new THREE.WebGLRenderTarget(heightRes, heightRes, {
        type: THREE.FloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter
      })
    ];

    // Brush shader for height modification
    const brushMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tHeight: { value: null },
        uBrushPos: { value: new THREE.Vector2() },
        uBrushRadius: { value: params.brushRadius },
        uBrushStrength: { value: 0.0 }
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tHeight;
        uniform vec2 uBrushPos;
        uniform float uBrushRadius;
        uniform float uBrushStrength;
        varying vec2 vUv;

        void main() {
          vec4 heightData = texture2D(tHeight, vUv);
          float dist = length(vUv - uBrushPos);

          // Gaussian falloff
          float falloff = exp(-dist * dist / (uBrushRadius * uBrushRadius * 0.5));
          float delta = uBrushStrength * falloff * 0.01;

          heightData.r += delta;
          heightData.r = clamp(heightData.r, -1.0, 1.0);

          gl_FragColor = heightData;
        }
      `
    });

    const brushScene = new THREE.Scene();
    const brushCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const brushQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      brushMaterial
    );
    brushScene.add(brushQuad);

    // Wind deformation shader
    const windMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tHeight: { value: null },
        uWindDirection: { value: new THREE.Vector2(0, 1) },
        uWindStrength: { value: 0.0 },
        uWindSlopeFactor: { value: params.windSlopeFactor },
        uDeltaTime: { value: 0.016 }
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tHeight;
        uniform vec2 uWindDirection;
        uniform float uWindStrength;
        uniform float uWindSlopeFactor;
        uniform float uDeltaTime;
        varying vec2 vUv;

        void main() {
          vec4 heightData = texture2D(tHeight, vUv);
          float h = heightData.r;

          // Calculate gradient using central difference
          float texelSize = 1.0 / 512.0;
          float hL = texture2D(tHeight, vUv + vec2(-texelSize, 0.0)).r;
          float hR = texture2D(tHeight, vUv + vec2(texelSize, 0.0)).r;
          float hD = texture2D(tHeight, vUv + vec2(0.0, -texelSize)).r;
          float hU = texture2D(tHeight, vUv + vec2(0.0, texelSize)).r;

          vec2 gradient = vec2(hR - hL, hU - hD) / (2.0 * texelSize);

          // Wind pushes terrain in direction of wind
          // dot(windDir, gradient) gives slope in wind direction
          float slopeInWindDir = dot(normalize(uWindDirection), gradient);

          // Accumulate height change based on wind and slope
          float heightDelta = uWindStrength * uWindSlopeFactor * slopeInWindDir * uDeltaTime * 0.1;

          h += heightDelta;
          h = clamp(h, -1.0, 1.0);

          gl_FragColor = vec4(h, heightData.gba);
        }
      `
    });

    const windQuad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      windMaterial
    );
    const windScene = new THREE.Scene();
    windScene.add(windQuad);

    // Initialize height field
    function resetHeightField() {
      const initMaterial = new THREE.MeshBasicMaterial({ color: 0x000000 });
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), initMaterial);
      const tempScene = new THREE.Scene();
      tempScene.add(quad);

      renderer.setRenderTarget(heightFBOs[0]);
      renderer.render(tempScene, brushCamera);
      renderer.setRenderTarget(heightFBOs[1]);
      renderer.render(tempScene, brushCamera);
      renderer.setRenderTarget(null);
    }
    resetHeightField();

    // Terrain layer shader
    const terrainRes = 256;
    const terrainGeometry = new THREE.PlaneGeometry(10, 10, terrainRes - 1, terrainRes - 1);
    terrainGeometry.rotateX(-Math.PI / 2);

    const terrainMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tHeight: { value: heightFBOs[0].texture },
        uHeightScale: { value: params.terrainHeightScale },
        uWaterLevel: { value: params.waterLevel },
        uTime: { value: 0 },
        uSunPosition: { value: new THREE.Vector3(10, 10, 0) }
      },
      vertexShader: `
        uniform sampler2D tHeight;
        uniform float uHeightScale;
        varying vec3 vPosition;
        varying vec3 vNormal;
        varying vec2 vUv;
        varying float vHeight;

        void main() {
          vUv = uv;
          float height = texture2D(tHeight, uv).r * uHeightScale;
          vHeight = height;

          // Calculate normal from height field
          float texelSize = 1.0 / 512.0;
          float hL = texture2D(tHeight, uv + vec2(-texelSize, 0.0)).r;
          float hR = texture2D(tHeight, uv + vec2(texelSize, 0.0)).r;
          float hD = texture2D(tHeight, uv + vec2(0.0, -texelSize)).r;
          float hU = texture2D(tHeight, uv + vec2(0.0, texelSize)).r;

          vec3 normal = normalize(vec3(hL - hR, 2.0 * texelSize * 512.0 / uHeightScale, hD - hU));
          vNormal = normalMatrix * normal;

          vec3 pos = position;
          pos.y = height;
          vPosition = (modelMatrix * vec4(pos, 1.0)).xyz;

          gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uWaterLevel;
        uniform float uTime;
        uniform vec3 uSunPosition;
        uniform sampler2D tHeight;
        varying vec3 vPosition;
        varying vec3 vNormal;
        varying vec2 vUv;
        varying float vHeight;

        // Shadow calculation using ray marching
        float calculateShadow(vec3 pos, vec3 sunDir) {
          if (sunDir.y <= 0.0) return 0.3; // Sun below horizon

          float shadow = 1.0;
          vec3 rayPos = pos + vec3(0.0, 0.05, 0.0); // Slightly above surface
          float stepSize = 0.25;

          // March towards sun
          for(int i = 0; i < 12; i++) {
            rayPos += sunDir * stepSize;

            // Convert world position to UV
            vec2 sampleUV = (rayPos.xz / 10.0) + 0.5;

            // Out of bounds check
            if(sampleUV.x < 0.0 || sampleUV.x > 1.0 || sampleUV.y < 0.0 || sampleUV.y > 1.0) {
              break;
            }

            // Sample height at this position
            float sampledHeight = texture2D(tHeight, sampleUV).r * 2.0;

            // If terrain is higher than ray, we're in shadow
            if(sampledHeight > rayPos.y + 0.05) {
              // Softer shadow based on distance
              float shadowStrength = 0.3 + (1.0 - float(i) / 12.0) * 0.4;
              shadow = shadowStrength;
              break;
            }
          }

          return shadow;
        }

        void main() {
          vec3 color;
          vec3 sunDir = normalize(uSunPosition);

          if (vHeight < uWaterLevel) {
            // Water shader
            vec3 waterColor = vec3(0.1, 0.3, 0.5);
            float fresnel = pow(1.0 - max(dot(normalize(vNormal), vec3(0, 1, 0)), 0.0), 2.0);
            color = mix(waterColor, vec3(0.4, 0.6, 0.8), fresnel * 0.5);

            float wave = sin(vUv.x * 50.0 + uTime) * cos(vUv.y * 50.0 + uTime) * 0.02;
            color += wave;
          } else {
            // Terrain material
            float slope = 1.0 - abs(dot(vNormal, vec3(0, 1, 0)));
            float normalizedHeight = (vHeight / 2.0 + 1.0) * 0.5;

            vec3 grassColor = vec3(0.3, 0.5, 0.2);
            vec3 rockColor = vec3(0.4, 0.35, 0.3);
            vec3 snowColor = vec3(0.9, 0.9, 0.95);

            color = grassColor;
            color = mix(color, rockColor, smoothstep(0.3, 0.6, slope));
            color = mix(color, snowColor, smoothstep(0.6, 0.85, normalizedHeight));

            // Calculate lighting
            float diffuse = max(dot(vNormal, sunDir), 0.0);

            // Calculate shadow
            float shadow = calculateShadow(vPosition, sunDir);

            // Ambient occlusion based on slope
            float ao = 1.0 - slope * 0.3;

            // Combine lighting
            float ambientStrength = 0.45;
            vec3 ambient = ambientStrength * color * ao;
            vec3 diffuseContrib = diffuse * color * shadow;

            color = ambient + diffuseContrib * 0.9;

            // Rim lighting for silhouette
            vec3 viewDir = normalize(cameraPosition - vPosition);
            float rimDot = 1.0 - max(dot(vNormal, viewDir), 0.0);
            float rim = pow(rimDot, 4.0) * max(sunDir.y, 0.0);
            color += rim * vec3(1.0, 0.9, 0.7) * 0.3 * diffuse;
          }

          gl_FragColor = vec4(color, 1.0);
        }
      `,
      side: THREE.DoubleSide
    });

    const terrainMesh = new THREE.Mesh(terrainGeometry, terrainMaterial);
    terrainMesh.position.y = -1.2;
    scene.add(terrainMesh);

    // Wireframe layer
    const wireGeometry = new THREE.PlaneGeometry(10, 10, 127, 127);
    wireGeometry.rotateX(-Math.PI / 2);

    const wireMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tHeight: { value: heightFBOs[0].texture },
        uHeightScale: { value: params.terrainHeightScale }
      },
      vertexShader: `
        uniform sampler2D tHeight;
        uniform float uHeightScale;
        varying vec3 vPosition;

        void main() {
          float height = texture2D(tHeight, uv).r * uHeightScale;
          vec3 pos = position;
          pos.y = height;
          vPosition = pos;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
        }
      `,
      fragmentShader: `
        void main() {
          gl_FragColor = vec4(0.7, 0.7, 0.7, 0.6);
        }
      `,
      wireframe: true,
      transparent: true,
      side: THREE.DoubleSide
    });

    const wireMesh = new THREE.Mesh(wireGeometry, wireMaterial);
    scene.add(wireMesh);



    // Cube wireframe
    const cubeGeometry = new THREE.BoxGeometry(10, 2.4, 10);
    const cubeEdges = new THREE.EdgesGeometry(cubeGeometry);
    const cubeLine = new THREE.LineSegments(
      cubeEdges,
      new THREE.LineBasicMaterial({ color: 0x444444 })
    );
    scene.add(cubeLine);

    // Interaction plane
    const interactionPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(10, 10),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    interactionPlane.rotateX(-Math.PI / 2);
    scene.add(interactionPlane);

    // Rain particle system
    const maxRaindrops = 2000;
    const rainGeometry = new THREE.BufferGeometry();
    const rainPositions = new Float32Array(maxRaindrops * 3);
    const rainVelocities = new Float32Array(maxRaindrops * 3);
    const rainLifetimes = new Float32Array(maxRaindrops);

    for (let i = 0; i < maxRaindrops; i++) {
      rainPositions[i * 3] = (Math.random() - 0.5) * 14;
      rainPositions[i * 3 + 1] = Math.random() * 15 + 5;
      rainPositions[i * 3 + 2] = (Math.random() - 0.5) * 14;
      rainVelocities[i * 3] = 0;
      rainVelocities[i * 3 + 1] = -0.5;
      rainVelocities[i * 3 + 2] = 0;
      rainLifetimes[i] = Math.random();
    }

    rainGeometry.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));

    const rainMaterial = new THREE.PointsMaterial({
      color: 0xaaddff,
      size: 0.15,
      transparent: true,
      opacity: 0.8,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true
    });

    const rainParticles = new THREE.Points(rainGeometry, rainMaterial);
    rainParticles.visible = true;
    scene.add(rainParticles);

    // Colorful cubes system
    const cubes = [];
    const maxCubes = 100;

    class ColorfulCube {
      constructor(x, y, z) {
        const size = 0.05 + Math.random() * 0.05;
        const geometry = new THREE.BoxGeometry(size, size, size);
        // Generate vibrant saturated colors
        const hue = Math.random();
        const saturation = 0.8 + Math.random() * 0.2; // 80-100% saturation
        const lightness = 0.5 + Math.random() * 0.2; // 50-70% lightness
        const color = new THREE.Color().setHSL(hue, saturation, lightness);
        const material = new THREE.MeshStandardMaterial({
          color: color,
          emissive: color,
          emissiveIntensity: 0.5,
          metalness: 0.7,
          roughness: 0.3
        });
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.position.set(x, y, z);
        this.mesh.castShadow = true;

        this.velocity = new THREE.Vector3(0, 0, 0);
        this.onGround = false;
        this.moveDirection = new THREE.Vector2(
          (Math.random() - 0.5) * 0.02,
          (Math.random() - 0.5) * 0.02
        );
        this.moveTimer = 0;
        this.changeDirectionInterval = 2 + Math.random() * 3;

        scene.add(this.mesh);
      }

      update(deltaTime) {
        if (!this.onGround) {
          // Falling physics
          this.velocity.y -= 9.8 * deltaTime;
          this.mesh.position.add(this.velocity.clone().multiplyScalar(deltaTime));

          // Check ground collision
          const uv = new THREE.Vector2(
            (this.mesh.position.x / 10) + 0.5,
            (this.mesh.position.z / 10) + 0.5
          );

          if (uv.x >= 0 && uv.x <= 1 && uv.y >= 0 && uv.y <= 1) {
            const terrainY = -1.2;
            if (this.mesh.position.y <= terrainY + 0.1) {
              this.mesh.position.y = terrainY + 0.1;
              this.onGround = true;
              this.velocity.set(0, 0, 0);
            }
          }
        } else {
          // Random movement on terrain
          this.moveTimer += deltaTime;

          if (this.moveTimer >= this.changeDirectionInterval) {
            this.moveDirection.set(
              (Math.random() - 0.5) * 0.02,
              (Math.random() - 0.5) * 0.02
            );
            this.changeDirectionInterval = 2 + Math.random() * 3;
            this.moveTimer = 0;
          }

          this.mesh.position.x += this.moveDirection.x;
          this.mesh.position.z += this.moveDirection.y;

          // Boundary check
          if (Math.abs(this.mesh.position.x) > 4.9) {
            this.moveDirection.x *= -1;
            this.mesh.position.x = Math.sign(this.mesh.position.x) * 4.9;
          }
          if (Math.abs(this.mesh.position.z) > 4.9) {
            this.moveDirection.y *= -1;
            this.mesh.position.z = Math.sign(this.mesh.position.z) * 4.9;
          }

          this.mesh.position.y = -1.2 + 0.1;
          this.mesh.rotation.y += 0.5 * deltaTime;
        }
      }

      remove() {
        scene.remove(this.mesh);
        this.mesh.geometry.dispose();
        this.mesh.material.dispose();
      }
    }

    function spawnCubesAt(x, y, z) {
      const spawnCount = 8 + Math.floor(Math.random() * 8);
      for (let i = 0; i < spawnCount; i++) {
        if (cubes.length >= maxCubes) {
          const oldCube = cubes.shift();
          oldCube.remove();
        }

        const offsetX = (Math.random() - 0.5) * 0.5;
        const offsetZ = (Math.random() - 0.5) * 0.5;
        const cube = new ColorfulCube(
          x + offsetX,
          y + 0.5 + Math.random() * 0.5,
          z + offsetZ
        );

        cube.velocity.set(
          (Math.random() - 0.5) * 2,
          Math.random() * 2,
          (Math.random() - 0.5) * 2
        );

        cubes.push(cube);
      }
    }

    // Audio context for rain sound
    let audioContext = null;
    let rainOscillators = [];
    let rainGainNode = null;
    let windOscillators = [];
    let windGainNode = null;
    let windFilterNode = null;

    function initAudio() {
      if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();

        // Rain gain node
        rainGainNode = audioContext.createGain();
        rainGainNode.gain.value = 0;
        rainGainNode.connect(audioContext.destination);

        // Wind gain and filter nodes
        windGainNode = audioContext.createGain();
        windGainNode.gain.value = 0;

        windFilterNode = audioContext.createBiquadFilter();
        windFilterNode.type = 'lowpass';
        windFilterNode.frequency.value = 800;
        windFilterNode.Q.value = 0.5;

        windGainNode.connect(windFilterNode);
        windFilterNode.connect(audioContext.destination);
      }
    }

    function updateRainSound(intensity) {
      if (!audioContext) return;

      const targetVolume = intensity * 0.15;
      rainGainNode.gain.linearRampToValueAtTime(targetVolume, audioContext.currentTime + 0.1);

      // Create subtle rain noise
      if (intensity > 0 && rainOscillators.length === 0) {
        for (let i = 0; i < 3; i++) {
          const osc = audioContext.createOscillator();
          const filter = audioContext.createBiquadFilter();
          filter.type = 'lowpass';
          filter.frequency.value = 2000 + Math.random() * 1000;

          osc.type = 'sine';
          osc.frequency.value = 100 + Math.random() * 100;
          osc.connect(filter);
          filter.connect(rainGainNode);
          osc.start();
          rainOscillators.push({ osc, filter });
        }
      } else if (intensity === 0 && rainOscillators.length > 0) {
        rainOscillators.forEach(({ osc }) => osc.stop());
        rainOscillators = [];
      }
    }

    function updateWindSound(strength) {
      if (!audioContext) return;

      const targetVolume = strength * 0.08; // Gentle volume
      windGainNode.gain.linearRampToValueAtTime(targetVolume, audioContext.currentTime + 0.2);

      // Adjust filter frequency based on wind strength
      const targetFreq = 600 + strength * 400;
      windFilterNode.frequency.linearRampToValueAtTime(targetFreq, audioContext.currentTime + 0.2);

      // Create gentle wind sound
      if (strength > 0 && windOscillators.length === 0) {
        // Low frequency rumble
        const bassOsc = audioContext.createOscillator();
        bassOsc.type = 'sine';
        bassOsc.frequency.value = 60;
        bassOsc.connect(windGainNode);
        bassOsc.start();

        // Mid frequency whoosh
        const midOsc = audioContext.createOscillator();
        midOsc.type = 'sine';
        midOsc.frequency.value = 200;
        midOsc.connect(windGainNode);
        midOsc.start();

        // Gentle noise layer
        const noiseOsc = audioContext.createOscillator();
        noiseOsc.type = 'sine';
        noiseOsc.frequency.value = 400;
        noiseOsc.connect(windGainNode);
        noiseOsc.start();

        windOscillators = [bassOsc, midOsc, noiseOsc];

        // Add subtle frequency modulation for natural feel
        const lfo = audioContext.createOscillator();
        const lfoGain = audioContext.createGain();
        lfo.frequency.value = 0.3; // Slow modulation
        lfoGain.gain.value = 20; // Subtle variation
        lfo.connect(lfoGain);
        lfoGain.connect(midOsc.frequency);
        lfo.start();
        windOscillators.push(lfo);

      } else if (strength === 0 && windOscillators.length > 0) {
        windOscillators.forEach(osc => {
          try {
            osc.stop();
          } catch(e) {}
        });
        windOscillators = [];
      }
    }

    // Raycaster for interaction
    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    let isDrawing = false;
    let prevY = 0;

    function onPointerDown(event) {
      const rect = renderer.domElement.getBoundingClientRect();
      previousMousePosition = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top
      };

      if (event.button === 2 || event.ctrlKey || event.metaKey) {
        isRightDrag = true;
        event.preventDefault();
      } else {
        isDrawing = true;
        prevY = event.clientY;
      }
      isDragging = true;
    }

    function onPointerMove(event) {
      const rect = renderer.domElement.getBoundingClientRect();
      const deltaX = event.clientX - rect.left - previousMousePosition.x;
      const deltaY = event.clientY - rect.top - previousMousePosition.y;

      if (isDragging && (isRightDrag || event.ctrlKey || event.metaKey)) {
        // Camera rotation
        cameraRotation.theta -= deltaX * 0.01;
        cameraRotation.phi = Math.max(0.1, Math.min(Math.PI / 2 - 0.1, cameraRotation.phi - deltaY * 0.01));
        updateCameraPosition();
      } else if (isDrawing) {
        // Terrain editing
        mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

        raycaster.setFromCamera(mouse, camera);
        const intersects = raycaster.intersectObject(interactionPlane);

        if (intersects.length > 0) {
          const uv = intersects[0].uv;
          const deltaYTerrain = prevY - event.clientY;
          const clampedDelta = Math.max(-params.maxDeltaClamp, Math.min(params.maxDeltaClamp, deltaYTerrain));
          const strength = params.brushStrength * clampedDelta;

          // Apply brush to height field
          brushMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;
          brushMaterial.uniforms.uBrushPos.value.set(uv.x, uv.y);
          brushMaterial.uniforms.uBrushRadius.value = params.brushRadius;
          brushMaterial.uniforms.uBrushStrength.value = strength;

          const nextFBO = 1 - currentFBO;
          renderer.setRenderTarget(heightFBOs[nextFBO]);
          renderer.render(brushScene, brushCamera);
          renderer.setRenderTarget(null);

          currentFBO = nextFBO;

          // Update all layers
          terrainMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;
          wireMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;

          prevY = event.clientY;
        }
      }

      previousMousePosition = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top
      };
    }

    function onPointerUp() {
      isDrawing = false;
      isDragging = false;
      isRightDrag = false;
    }

    function onWheel(event) {
      event.preventDefault();
      cameraDistance = Math.max(10, Math.min(50, cameraDistance + event.deltaY * 0.05));
      updateCameraPosition();
    }

    function onContextMenu(event) {
      event.preventDefault();
    }

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointerleave', onPointerUp);
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false });
    renderer.domElement.addEventListener('contextmenu', onContextMenu);

    // Double click to spawn cubes
    renderer.domElement.addEventListener('dblclick', (e) => {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(mouse, camera);

      const spawnPlane = new THREE.Mesh(
        new THREE.PlaneGeometry(10, 10),
        new THREE.MeshBasicMaterial()
      );
      spawnPlane.position.y = 2;
      spawnPlane.rotateX(-Math.PI / 2);

      const intersects = raycaster.intersectObject(spawnPlane);
      if (intersects.length > 0) {
        const point = intersects[0].point;
        spawnCubesAt(point.x, point.y, point.z);
      }
    });

    // Keyboard controls
    function onKeyDown(event) {
      switch(event.key) {
        case '[':
          params.brushRadius = Math.max(0.01, params.brushRadius - 0.01);
          break;
        case ']':
          params.brushRadius = Math.min(0.2, params.brushRadius + 0.01);
          break;
        case '-':
          params.brushStrength = Math.max(0.5, params.brushStrength - 0.5);
          break;
        case '=':
          params.brushStrength = Math.min(5.0, params.brushStrength + 0.5);
          break;
        case 'r':
        case 'R':
          resetHeightField();
          // Clear all cubes
          cubes.forEach(cube => cube.remove());
          cubes.length = 0;
          break;
      }
    }
    window.addEventListener('keydown', onKeyDown);

    // Handle custom events from knobs
    function handleRainChange(e) {
      params.rainIntensity = e.detail;
      if (e.detail > 0 && !audioContext) {
        initAudio();
      }
      updateRainSound(e.detail);
    }

    function handleWindChange(e) {
      params.windStrength = e.detail;
      if (e.detail > 0 && !audioContext) {
        initAudio();
      }
      updateWindSound(e.detail);
    }

    function handleWindClick(e) {
      // Only show selector if direction hasn't been selected yet
      if (!windDirectionSelected) {
        showWindSelector = true;
        updateWindSelector();
      }
    }

    function handleTimeChange(e) {
      params.timeOfDay = e.detail;
      updateSunPosition(e.detail);
    }

    container.addEventListener('rainChange', handleRainChange);
    container.addEventListener('windChange', handleWindChange);
    container.addEventListener('windClick', handleWindClick);
    container.addEventListener('timeChange', handleTimeChange);

    // Initialize sun position
    updateSunPosition(params.timeOfDay);

    // Wind direction selector
    function updateWindSelector() {
      const existingSelector = document.getElementById('windSelector');
      if (existingSelector) {
        existingSelector.remove();
      }

      if (showWindSelector) {
        const selector = document.createElement('div');
        selector.id = 'windSelector';
        selector.style.cssText = `
          position: fixed;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          z-index: 1000;
          animation: fadeIn 0.2s ease-out;
          pointer-events: auto;
        `;

        const style = document.createElement('style');
        style.textContent = `
          @keyframes fadeIn {
            from { opacity: 0; transform: translate(-50%, -50%) scale(0.95); }
            to { opacity: 1; transform: translate(-50%, -50%) scale(1); }
          }
          @keyframes fadeOut {
            from { opacity: 1; transform: translate(-50%, -50%) scale(1); }
            to { opacity: 0; transform: translate(-50%, -50%) scale(0.95); }
          }
        `;
        document.head.appendChild(style);

        const directions = [
          { name: 'N', label: 'NORTH', x: 0, y: 1, pos: 'top: -80px; left: 50%; transform: translateX(-50%);' },
          { name: 'S', label: 'SOUTH', x: 0, y: -1, pos: 'bottom: -80px; left: 50%; transform: translateX(-50%);' },
          { name: 'E', label: 'EAST', x: 1, y: 0, pos: 'right: -80px; top: 50%; transform: translateY(-50%);' },
          { name: 'W', label: 'WEST', x: -1, y: 0, pos: 'left: -80px; top: 50%; transform: translateY(-50%);' }
        ];

        const buttonContainer = document.createElement('div');
        buttonContainer.style.cssText = `
          position: relative;
          width: 100px;
          height: 100px;
        `;

        directions.forEach(dir => {
          const btn = document.createElement('button');
          btn.textContent = dir.label;
          btn.style.cssText = `
            position: absolute;
            ${dir.pos}
            padding: 10px 16px;
            background: rgba(34, 34, 34, 0.95);
            border: 2px solid #666;
            color: #ccc;
            font-family: monospace;
            font-size: 11px;
            letter-spacing: 1px;
            cursor: pointer;
            border-radius: 5px;
            transition: all 0.2s;
            backdrop-filter: blur(10px);
            white-space: nowrap;
          `;

          btn.onmouseenter = () => {
            btn.style.background = 'rgba(68, 68, 68, 0.95)';
            btn.style.borderColor = '#fff';
            btn.style.color = '#fff';
            btn.style.transform = btn.style.transform.includes('translateX')
              ? btn.style.transform.replace(')', ' scale(1.1))')
              : btn.style.transform.replace(')', ' scale(1.1))');
          };
          btn.onmouseleave = () => {
            btn.style.background = 'rgba(34, 34, 34, 0.95)';
            btn.style.borderColor = '#666';
            btn.style.color = '#ccc';
            btn.style.transform = btn.style.transform.replace(' scale(1.1)', '');
          };

          btn.onclick = (e) => {
            e.preventDefault();
            e.stopPropagation();

            // Set wind direction
            windDirectionName = dir.name;
            windDirectionSelected = true;
            params.windDirection.set(dir.x, dir.y);

            // Update state
            showWindSelector = false;

            // Remove the selector from DOM immediately
            const selectorElement = document.getElementById('windSelector');
            if (selectorElement && selectorElement.parentNode) {
              document.body.removeChild(selectorElement);
            }
          };

          buttonContainer.appendChild(btn);
        });

        selector.appendChild(buttonContainer);
        document.body.appendChild(selector);
      }
    }

    // Handle window resize
    function onWindowResize() {
      camera.aspect = container.clientWidth / container.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    }
    window.addEventListener('resize', onWindowResize);

    // Animation loop
    let time = 0;
    let waterLevelTarget = 0;
    let lastTime = performance.now();

    function animate() {
      requestAnimationFrame(animate);

      const currentTime = performance.now();
      const deltaTime = Math.min((currentTime - lastTime) / 1000, 0.1);
      lastTime = currentTime;

      time += 0.01;

      // Update sun position and shadows every frame
      updateSunPosition(params.timeOfDay);

      // Apply wind deformation if wind strength > 0
      if (params.windStrength > 0.01) {
        windMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;
        windMaterial.uniforms.uWindDirection.value.copy(params.windDirection);
        windMaterial.uniforms.uWindStrength.value = params.windStrength;
        windMaterial.uniforms.uWindSlopeFactor.value = params.windSlopeFactor;
        windMaterial.uniforms.uDeltaTime.value = deltaTime;

        const nextFBO = 1 - currentFBO;
        renderer.setRenderTarget(heightFBOs[nextFBO]);
        renderer.render(windScene, brushCamera);
        renderer.setRenderTarget(null);

        currentFBO = nextFBO;

        // Update all layers
        terrainMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;
        wireMaterial.uniforms.tHeight.value = heightFBOs[currentFBO].texture;
      }

      // Update rain particles
      const positions = rainGeometry.attributes.position.array;
      const activeRaindrops = Math.floor(params.rainIntensity * maxRaindrops);

      for (let i = 0; i < maxRaindrops; i++) {
        if (i < activeRaindrops) {
          // Move raindrop down
          positions[i * 3 + 1] += rainVelocities[i * 3 + 1] * (1 + params.rainIntensity);

          // Reset raindrop when it hits below the cube
          if (positions[i * 3 + 1] < -2) {
            positions[i * 3] = (Math.random() - 0.5) * 14;
            positions[i * 3 + 1] = 10 + Math.random() * 5;
            positions[i * 3 + 2] = (Math.random() - 0.5) * 14;
          }
        } else {
          // Move inactive raindrops far away
          positions[i * 3 + 1] = -1000;
        }
      }
      rainGeometry.attributes.position.needsUpdate = true;

      // Make rain visible when intensity > 0
      rainParticles.visible = params.rainIntensity > 0.01;

      // Update colorful cubes
      cubes.forEach(cube => cube.update(deltaTime));

      // Update water level based on rain
      waterLevelTarget = -0.3 + params.rainIntensity * 0.8;
      params.waterLevel += (waterLevelTarget - params.waterLevel) * 0.02;

      // Update uniforms
      terrainMaterial.uniforms.uTime.value = time;
      terrainMaterial.uniforms.uHeightScale.value = params.terrainHeightScale;
      terrainMaterial.uniforms.uWaterLevel.value = params.waterLevel;
      terrainMaterial.uniforms.uSunPosition.value.copy(sunMesh.position);
      wireMaterial.uniforms.uHeightScale.value = params.terrainHeightScale;

      renderer.render(scene, camera);
    }
    animate();

    // Cleanup
    return () => {
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('rainChange', handleRainChange);
      container.removeEventListener('windChange', handleWindChange);
      container.removeEventListener('windClick', handleWindClick);
      container.removeEventListener('timeChange', handleTimeChange);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointerleave', onPointerUp);
      renderer.domElement.removeEventListener('wheel', onWheel);
      renderer.domElement.removeEventListener('contextmenu', onContextMenu);
      if (audioContext) {
        rainOscillators.forEach(({ osc }) => osc.stop());
        windOscillators.forEach(osc => {
          try {
            osc.stop();
          } catch(e) {}
        });
        audioContext.close();
      }
      const selector = document.getElementById('windSelector');
      if (selector) selector.remove();
      container.removeChild(renderer.domElement);
      renderer.dispose();
    };
  }, []);

  return (
    <div style={{ width: '100vw', height: '100vh', margin: 0, padding: 0, overflow: 'hidden' }}>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

      <div style={{
        position: 'absolute',
        top: 20,
        left: 20,
        color: 'white',
        fontFamily: 'monospace',
        fontSize: '12px',
        background: 'rgba(0,0,0,0.7)',
        padding: '10px',
        borderRadius: '5px',
        pointerEvents: 'none'
      }}>
        <div>Drag terrain to edit</div>
        <div>Drag up: Raise mountains</div>
        <div>Drag down: Create lakes</div>
        <div style={{ marginTop: '10px' }}>Right-click/Ctrl+Drag: Rotate view</div>
        <div>Mouse wheel: Zoom</div>
        <div style={{ marginTop: '10px' }}>Shortcuts:</div>
        <div>[ / ] : Adjust brush size</div>
        <div>- / = : Adjust brush strength</div>
        <div>R : Reset terrain</div>
      </div>

      {/* Control Knobs */}
      <div style={{
        position: 'absolute',
        bottom: 40,
        left: '50%',
        transform: 'translateX(-50%)',
        display: 'flex',
        gap: '80px',
        alignItems: 'center'
      }}>
        {/* Rain Knob */}
        <KnobControl
          label="RAIN"
          value={0}
          onChange={(value) => {
            if (containerRef.current) {
              const event = new CustomEvent('rainChange', { detail: value });
              containerRef.current.dispatchEvent(event);
            }
          }}
        />

        {/* Wind Knob */}
        <KnobControl
          label="WIND"
          value={0}
          isButton={true}
          onChange={(value) => {
            if (containerRef.current) {
              const event = new CustomEvent('windChange', { detail: value });
              containerRef.current.dispatchEvent(event);
            }
          }}
          onClick={() => {
            if (containerRef.current) {
              const event = new CustomEvent('windClick');
              containerRef.current.dispatchEvent(event);
            }
          }}
        />

        {/* Time Knob */}
        <KnobControl
          label="TIME"
          value={0.5}
          onChange={(value) => {
            if (containerRef.current) {
              const event = new CustomEvent('timeChange', { detail: value });
              containerRef.current.dispatchEvent(event);
            }
          }}
        />
      </div>
    </div>
  );
};

const KnobControl = ({ label, value: initialValue, onChange, onClick, isButton = false }) => {
  const [value, setValue] = React.useState(initialValue);
  const [isDragging, setIsDragging] = React.useState(false);
  const [startAngle, setStartAngle] = React.useState(0);
  const knobRef = React.useRef(null);

  const angle = -135 + value * 270; // -135° to 135° range

  const handlePointerDown = (e) => {
    if (isButton && e.target === knobRef.current) {
      // Only trigger onClick if clicking the knob itself (not dragging)
      const rect = knobRef.current.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const distance = Math.sqrt(Math.pow(e.clientX - centerX, 2) + Math.pow(e.clientY - centerY, 2));

      // If click is near center, treat as button click
      if (distance < 15) {
        if (onClick) onClick();
        return;
      }
    }

    if (isButton) {
      // For wind knob, always allow dragging
      setIsDragging(true);
      const rect = knobRef.current.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const currentAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX);
      setStartAngle(currentAngle - (angle * Math.PI / 180));
      e.preventDefault();
      return;
    }

    setIsDragging(true);
    const rect = knobRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const currentAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX);
    setStartAngle(currentAngle - (angle * Math.PI / 180));
    e.preventDefault();
  };

  const handlePointerMove = (e) => {
    if (!isDragging) return;

    const rect = knobRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const currentAngle = Math.atan2(e.clientY - centerY, e.clientX - centerX);
    const degrees = (currentAngle - startAngle) * 180 / Math.PI;
    const normalized = (degrees + 135) / 270;
    const clampedValue = Math.max(0, Math.min(1, normalized));

    setValue(clampedValue);
    onChange(clampedValue);
  };

  const handlePointerUp = () => {
    setIsDragging(false);
  };

  React.useEffect(() => {
    if (isDragging) {
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
      };
    }
  }, [isDragging, startAngle]);

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '10px',
      userSelect: 'none'
    }}>
      <div
        ref={knobRef}
        onPointerDown={handlePointerDown}
        style={{
          width: '60px',
          height: '60px',
          borderRadius: '50%',
          background: 'linear-gradient(145deg, #2a2a2a, #1a1a1a)',
          border: '2px solid #444',
          cursor: 'pointer',
          position: 'relative',
          boxShadow: '0 4px 10px rgba(0,0,0,0.5), inset 0 2px 5px rgba(255,255,255,0.1)'
        }}
      >
        {/* Center dot */}
        <div style={{
          position: 'absolute',
          width: '8px',
          height: '8px',
          borderRadius: '50%',
          background: '#666',
          top: '50%',
          left: '50%',
          transform: 'translate(-50%, -50%)'
        }} />

        {/* Indicator line */}
        <div style={{
          position: 'absolute',
          width: '2px',
          height: '20px',
          background: '#fff',
          top: '8px',
          left: '50%',
          transformOrigin: 'bottom center',
          transform: `translateX(-50%) rotate(${angle}deg)`,
          transition: isDragging ? 'none' : 'transform 0.1s'
        }} />

        {/* Range indicators */}
        <div style={{
          position: 'absolute',
          width: '4px',
          height: '4px',
          borderRadius: '50%',
          background: '#555',
          top: '5px',
          left: '8px'
        }} />
        <div style={{
          position: 'absolute',
          width: '4px',
          height: '4px',
          borderRadius: '50%',
          background: '#555',
          top: '5px',
          right: '8px'
        }} />
      </div>

      <div style={{
        color: '#aaa',
        fontSize: '11px',
        fontFamily: 'monospace',
        letterSpacing: '1px'
      }}>
        {label}
      </div>
    </div>
  );
};

export default TerrainCubeEditor;
