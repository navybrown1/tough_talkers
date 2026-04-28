import * as THREE from 'three';

// --- Types & Interfaces ---
export interface NPCState {
  id: string;
  name: string;
  mesh: THREE.Group;
  healthBar: THREE.Group;
  hp: number;
  maxHp: number;
  isHostile: boolean;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  nextAttackTime: number;
  wanderTimer: number;
  wanderDir: THREE.Vector3;
}

export interface PlayerState {
  mesh: THREE.Group;
  hp: number;
  maxHp: number;
  stamina: number;
  maxStamina: number;
  isBlocking: boolean;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  facing: THREE.Vector3;
}

type OnInteractCallback = (npc: NPCState | null) => void;
type OnAttackHitCallback = (entityType: 'player' | 'npc', source: string, damage: number) => void;
type OnDamageTextCallback = (amount: number, worldPos: THREE.Vector3, isCrit: boolean) => void;

// --- Key Constants ---
const MOVEMENT_SPEED = 8.0;
const NPC_FOLLOW_SPEED = 4.5;
const NPC_WANDER_SPEED = 1.5;
const INTERACT_DIST = 3.0;
const ATTACK_RANGE = 2.0;

export class GameEngine {
  public scene: THREE.Scene;
  public camera: THREE.PerspectiveCamera;
  public renderer: THREE.WebGLRenderer;
  private animFrameId: number = 0;
  private clock: THREE.Clock;

  // Entities
  public player!: PlayerState;
  public npcs: NPCState[] = [];
  private collidables: THREE.Object3D[] = [];
  
  // Hitboxes (visual)
  private activeHitboxes: { mesh: THREE.Mesh; expiresAt: number }[] = [];
  private activeShockwaves: { mesh: THREE.Mesh; expiresAt: number; maxRadius: number; startRadius: number }[] = [];

  // Input
  public keys: { [key: string]: boolean } = {};
  public isChatOpen = false;

  // Feedback
  private shakeIntensity = 0;
  private audioCtx: AudioContext | null = null;
  private hitFlashOverlay: HTMLDivElement | null = null; // Visual red flash overlay

  // Callbacks
  private onInteractPrompt: OnInteractCallback = () => {};
  private onPlayerHealthChange: (hp: number) => void = () => {};
  private onPlayerStaminaChange: (stamina: number) => void = () => {};
  private onNpcHealthChange: (npcId: string, hp: number) => void = () => {};
  private onDamageText: OnDamageTextCallback = () => {};

  private currentInteractableNpc: NPCState | null = null;
  private isAttacking = false;
  private attackCooldown = 0;

  constructor(
    container: HTMLDivElement,
    callbacks: {
      onInteractPrompt: OnInteractCallback;
      onPlayerHealthChange: (hp: number) => void;
      onPlayerStaminaChange: (st: number) => void;
      onNpcHealthChange: (npcId: string, hp: number) => void;
      onDamageText: OnDamageTextCallback;
    }
  ) {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0f0f1a);
    // Fog for depth
    this.scene.fog = new THREE.FogExp2(0x0a0a0a, 0.03);

    const aspect = container.clientWidth / container.clientHeight;
    this.camera = new THREE.PerspectiveCamera(60, aspect, 0.1, 100);
    // Fixed angled follow camera (Isometric-ish)
    this.camera.position.set(0, 15, 15);
    this.camera.lookAt(0, 0, 0);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    container.appendChild(this.renderer.domElement);
    
    // Hit flash div
    this.hitFlashOverlay = document.createElement('div');
    this.hitFlashOverlay.style.position = 'absolute';
    this.hitFlashOverlay.style.inset = '0';
    this.hitFlashOverlay.style.backgroundColor = 'red';
    this.hitFlashOverlay.style.opacity = '0';
    this.hitFlashOverlay.style.pointerEvents = 'none';
    this.hitFlashOverlay.style.transition = 'opacity 0.2s ease-out';
    this.hitFlashOverlay.style.zIndex = '50';
    container.parentElement?.appendChild(this.hitFlashOverlay);

    this.clock = new THREE.Clock();
    
    this.onInteractPrompt = callbacks.onInteractPrompt;
    this.onPlayerHealthChange = callbacks.onPlayerHealthChange;
    this.onPlayerStaminaChange = callbacks.onPlayerStaminaChange;
    this.onNpcHealthChange = callbacks.onNpcHealthChange;
    this.onDamageText = callbacks.onDamageText;

    this.initScene();
    this.setupInput();

    // Start loop
    const animate = () => {
      this.animFrameId = requestAnimationFrame(animate);
      this.update();
      this.renderer.render(this.scene, this.camera);
    };
    animate();
  }

  private initAudio() {
    if (!this.audioCtx) {
      const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioContextCtor) {
         this.audioCtx = new AudioContextCtor();
      }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
    }
  }

  private playSoundEffect(type: 'punch' | 'pain') {
    if (!this.audioCtx) return;
    
    const osc = this.audioCtx.createOscillator();
    const gain = this.audioCtx.createGain();
    
    if (type === 'punch') {
        osc.type = 'square';
        osc.frequency.setValueAtTime(150, this.audioCtx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(0.01, this.audioCtx.currentTime + 0.1);
        
        gain.gain.setValueAtTime(0.8, this.audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, this.audioCtx.currentTime + 0.1);
        
        osc.connect(gain);
        gain.connect(this.audioCtx.destination);
        
        osc.start();
        osc.stop(this.audioCtx.currentTime + 0.1);
    } else {
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(300, this.audioCtx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(50, this.audioCtx.currentTime + 0.3);
        
        gain.gain.setValueAtTime(0.6, this.audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, this.audioCtx.currentTime + 0.3);
        
        osc.connect(gain);
        gain.connect(this.audioCtx.destination);
        
        osc.start();
        osc.stop(this.audioCtx.currentTime + 0.3);
    }
  }

  public addScreenShake(amount: number) {
    this.shakeIntensity = Math.min(this.shakeIntensity + amount, 2.0);
  }

  private triggerHitFlash() {
      if (this.hitFlashOverlay) {
          this.hitFlashOverlay.style.transition = 'none';
          this.hitFlashOverlay.style.opacity = '0.4';
          // Trigger reflow
          void this.hitFlashOverlay.offsetWidth;
          this.hitFlashOverlay.style.transition = 'opacity 0.3s ease-out';
          this.hitFlashOverlay.style.opacity = '0';
      }
  }

  public resize(width: number, height: number) {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  public setHostile(npcId: string) {
    const npc = this.npcs.find((n) => n.id === npcId);
    if (npc) {
      npc.isHostile = true;
    }
  }

  public getPlayer(): PlayerState {
      return this.player;
  }

  private createCharacter(color: number, isPlayer: boolean): THREE.Group {
    const group = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.1 });

    // Body
    const bodyGeo = new THREE.BoxGeometry(0.8, 1.1, 0.5);
    const body = new THREE.Mesh(bodyGeo, mat);
    body.position.y = 1.0;
    body.castShadow = true;
    group.add(body);

    // Head
    const headGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    const head = new THREE.Mesh(headGeo, mat);
    head.position.y = 1.8;
    head.castShadow = true;
    group.add(head);

    // Face features (Eyes)
    const eyeGeo = new THREE.BoxGeometry(0.1, 0.1, 0.1);
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const pupilMat = new THREE.MeshStandardMaterial({ color: 0x000000 });
    
    // Left eye
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(-0.15, 0.05, 0.26);
    const pupilL = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.04), pupilMat);
    pupilL.position.set(0, 0, 0.05);
    eyeL.add(pupilL);
    head.add(eyeL);
    
    // Right eye
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(0.15, 0.05, 0.26);
    const pupilR = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.04, 0.04), pupilMat);
    pupilR.position.set(0, 0, 0.05);
    eyeR.add(pupilR);
    head.add(eyeR);

    // Mouth
    const mouthGeo = new THREE.BoxGeometry(0.2, 0.05, 0.1);
    const mouthMat = new THREE.MeshStandardMaterial({ color: 0x222222 });
    const mouth = new THREE.Mesh(mouthGeo, mouthMat);
    mouth.position.set(0, -0.15, 0.26);
    head.add(mouth);

    // Arms
    const armGeo = new THREE.BoxGeometry(0.25, 0.9, 0.25);
    
    const armL = new THREE.Mesh(armGeo, mat);
    armL.position.set(-0.55, 1.1, 0);
    // Move pivot point to shoulder
    armL.geometry.translate(0, -0.35, 0); 
    armL.castShadow = true;
    group.add(armL);

    const armR = new THREE.Mesh(armGeo, mat);
    armR.position.set(0.55, 1.1, 0);
    armR.geometry.translate(0, -0.35, 0);
    armR.castShadow = true;
    group.add(armR);

    // Legs
    const legGeo = new THREE.BoxGeometry(0.3, 0.8, 0.3);
    
    const legL = new THREE.Mesh(legGeo, mat);
    legL.position.set(-0.2, 0.4, 0);
    // Move pivot point to hip
    legL.geometry.translate(0, -0.4, 0);
    legL.castShadow = true;
    group.add(legL);

    const legR = new THREE.Mesh(legGeo, mat);
    legR.position.set(0.2, 0.4, 0);
    legR.geometry.translate(0, -0.4, 0);
    legR.castShadow = true;
    group.add(legR);

    group.userData = {
        armL, armR, legL, legR, head,
        baseColor: color
    };

    return group;
  }

  private initScene() {
    // Lights
    const ambLight = new THREE.AmbientLight(0xffffff, 0.4);
    this.scene.add(ambLight);

    const dirLight = new THREE.DirectionalLight(0xffaa88, 0.8);
    dirLight.position.set(10, 20, 10);
    dirLight.castShadow = true;
    dirLight.shadow.camera.left = -20;
    dirLight.shadow.camera.right = 20;
    dirLight.shadow.camera.top = 20;
    dirLight.shadow.camera.bottom = -20;
    this.scene.add(dirLight);

    // Floor
    const floorGeo = new THREE.PlaneGeometry(60, 60);
    const floorMat = new THREE.MeshStandardMaterial({ color: 0x2d2d2d, roughness: 0.9, metalness: 0.1 });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    // Basic Environment / Benches / Weights
    this.createProp(new THREE.Vector3(-10, 0.5, -5), new THREE.Vector3(2, 1, 6), 0x111111);
    this.createProp(new THREE.Vector3(10, 0.5, -5), new THREE.Vector3(2, 1, 6), 0x111111);
    this.createProp(new THREE.Vector3(-8, 1, 5), new THREE.Vector3(4, 2, 4), 0x3b4252); // Boxing ring base
    
    // Add some punching bags
    this.createPunchingBag(new THREE.Vector3(10, 2, 8));
    this.createPunchingBag(new THREE.Vector3(10, 2, 12));

    // Player setup
    const playerMesh = this.createCharacter(0x3b82f6, true);
    playerMesh.position.set(0, 0, 5);
    this.scene.add(playerMesh);

    this.player = {
      mesh: playerMesh,
      hp: 100,
      maxHp: 100,
      stamina: 100,
      maxStamina: 100,
      isBlocking: false,
      position: playerMesh.position,
      velocity: new THREE.Vector3(),
      facing: new THREE.Vector3(0, 0, -1),
    };

    // NPC Setup
    this.spawnNPC('bro1', 'Chad', new THREE.Vector3(-4, 0, -2), 0xef4444);
    this.spawnNPC('bro2', 'Brad', new THREE.Vector3(5, 0, -8), 0x10b981);
    this.spawnNPC('bro3', 'Thad', new THREE.Vector3(0, 0, -12), 0xf59e0b);
  }

  private createPunchingBag(pos: THREE.Vector3) {
      const sackGeo = new THREE.CylinderGeometry(0.5, 0.5, 2, 16);
      const sackMat = new THREE.MeshStandardMaterial({ color: 0x882222, roughness: 0.9, metalness: 0.1 });
      const sack = new THREE.Mesh(sackGeo, sackMat);
      sack.position.copy(pos);
      sack.castShadow = true;
      this.scene.add(sack);
      this.collidables.push(sack);
  }

  private createProp(pos: THREE.Vector3, size: THREE.Vector3, color: number) {
    const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
    const mat = new THREE.MeshStandardMaterial({ color });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(pos);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    this.collidables.push(mesh);
  }

  private spawnNPC(id: string, name: string, pos: THREE.Vector3, color: number) {
    const mesh = this.createCharacter(color, false);
    mesh.position.copy(pos);
    this.scene.add(mesh);
    
    // Add health bar
    const hbGroup = new THREE.Group();
    hbGroup.position.set(0, 2.8, 0);
    const bgGeo = new THREE.PlaneGeometry(1.2, 0.2);
    const bgMat = new THREE.MeshBasicMaterial({ color: 0x000000, depthTest: false, side: THREE.DoubleSide });
    const bg = new THREE.Mesh(bgGeo, bgMat);
    
    const fgGeo = new THREE.PlaneGeometry(1.15, 0.15);
    const fgMat = new THREE.MeshBasicMaterial({ color: 0x00ff00, depthTest: false, side: THREE.DoubleSide });
    const fg = new THREE.Mesh(fgGeo, fgMat);
    fg.position.z = 0.01;
    // Anchor left side
    fgGeo.translate(1.15/2, 0, 0);
    fg.position.x = -1.15/2;
    
    hbGroup.add(bg);
    hbGroup.add(fg);
    hbGroup.visible = false; // Hidden normally
    mesh.add(hbGroup);

    this.npcs.push({
      id,
      name,
      mesh,
      healthBar: hbGroup,
      hp: 100,
      maxHp: 100,
      isHostile: false,
      position: mesh.position,
      velocity: new THREE.Vector3(),
      nextAttackTime: 0,
      wanderTimer: Math.random() * 2,
      wanderDir: new THREE.Vector3(Math.random() - 0.5, 0, Math.random() - 0.5).normalize()
    });
  }

  private setupInput() {
    // We only capture standard movement and attack keys globally.
    // The UI handles its own stopPropagation in the chat box so these don't fire there.
    window.addEventListener('keydown', (e) => {
      this.initAudio();
      if (this.isChatOpen) return;
      this.keys[e.key.toLowerCase()] = true;
    });

    window.addEventListener('keyup', (e) => {
      this.keys[e.key.toLowerCase()] = false;
    });
  }

  private update() {
    const dt = Math.min(this.clock.getDelta(), 0.1);

    this.updatePlayer(dt);
    this.updateCamera();
    this.updateNPCs(dt);
    this.updateHitboxes(dt);
    this.updateShockwaves(dt);
    this.checkInteractions();
  }

  private animateCharacter(mesh: THREE.Group, speed: number, isAttacking: boolean, dt: number) {
      if (mesh.userData.armL) {
          const time = this.clock.elapsedTime;
          const isBlocking = mesh.userData.isBlocking;
          
          if (isBlocking) {
              // Arms up to block
              mesh.userData.armL.rotation.x = THREE.MathUtils.lerp(mesh.userData.armL.rotation.x, -Math.PI/1.5, dt * 10);
              mesh.userData.armL.rotation.z = THREE.MathUtils.lerp(mesh.userData.armL.rotation.z, 0.4, dt * 10);
              mesh.userData.armR.rotation.x = THREE.MathUtils.lerp(mesh.userData.armR.rotation.x, -Math.PI/1.5, dt * 10);
              mesh.userData.armR.rotation.z = THREE.MathUtils.lerp(mesh.userData.armR.rotation.z, -0.4, dt * 10);
          } else if (isAttacking) {
              // Both arms forward slightly
              mesh.userData.armL.rotation.x = THREE.MathUtils.lerp(mesh.userData.armL.rotation.x, -Math.PI/2, dt * 10);
              mesh.userData.armL.rotation.z = 0;
              mesh.userData.armR.rotation.x = THREE.MathUtils.lerp(mesh.userData.armR.rotation.x, -Math.PI/2, dt * 10);
              mesh.userData.armR.rotation.z = 0;
          } else if (speed > 0.1) {
              // Walk cycle
              const cycle = Math.sin(time * 10) * 0.5;
              mesh.userData.armL.rotation.x = cycle;
              mesh.userData.armR.rotation.x = -cycle;
              mesh.userData.legL.rotation.x = -cycle;
              mesh.userData.legR.rotation.x = cycle;
              mesh.userData.armL.rotation.z = 0;
              mesh.userData.armR.rotation.z = 0;
          } else {
              // Idle
              mesh.userData.armL.rotation.x = THREE.MathUtils.lerp(mesh.userData.armL.rotation.x, 0, dt * 5);
              mesh.userData.armR.rotation.x = THREE.MathUtils.lerp(mesh.userData.armR.rotation.x, 0, dt * 5);
              mesh.userData.legL.rotation.x = THREE.MathUtils.lerp(mesh.userData.legL.rotation.x, 0, dt * 5);
              mesh.userData.legR.rotation.x = THREE.MathUtils.lerp(mesh.userData.legR.rotation.x, 0, dt * 5);
              mesh.userData.armL.rotation.z = 0;
              mesh.userData.armR.rotation.z = 0;
          }
      }
  }

  private updatePlayer(dt: number) {
    if (this.player.hp <= 0 || this.isChatOpen) return;

    this.attackCooldown -= dt;

    this.player.isBlocking = !!this.keys['l'];
    this.player.mesh.userData.isBlocking = this.player.isBlocking;

    // Stamina regen
    if (!this.player.isBlocking && !this.isAttacking) {
        this.player.stamina = Math.min(this.player.maxStamina, this.player.stamina + 20 * dt);
        this.onPlayerStaminaChange(this.player.stamina);
    } else if (this.player.isBlocking) {
        // Minimal stamina regen while blocking
        this.player.stamina = Math.min(this.player.maxStamina, this.player.stamina + 5 * dt);
        this.onPlayerStaminaChange(this.player.stamina);
    }

    if (!this.isAttacking && this.attackCooldown <= 0 && !this.player.isBlocking) {
      if (this.keys['i'] && this.player.stamina >= 50) {
        this.player.stamina -= 50;
        this.onPlayerStaminaChange(this.player.stamina);
        this.executePlayerShockwave();
      } else if ((this.keys['j'] || this.keys['k']) && this.player.stamina >= 15) {
        this.player.stamina -= 15;
        this.onPlayerStaminaChange(this.player.stamina);
        this.executePlayerAttack(this.keys['j'] ? 'punch' : 'kick');
      }
    }

    const moveVec = new THREE.Vector3(0, 0, 0);
    if (this.keys['w']) moveVec.z -= 1;
    if (this.keys['s']) moveVec.z += 1;
    if (this.keys['a']) moveVec.x -= 1;
    if (this.keys['d']) moveVec.x += 1;

    let speed = MOVEMENT_SPEED;
    if (this.player.isBlocking) speed = MOVEMENT_SPEED * 0.4;
    if (this.isAttacking) speed = MOVEMENT_SPEED * 0.1; // slow when attacking
    
    if (this.keys['shift'] && this.player.stamina > 0 && moveVec.lengthSq() > 0) {
        speed = MOVEMENT_SPEED * 2.5;
        // Draining stamina for dash
        this.player.stamina = Math.max(0, this.player.stamina - 40 * dt);
        this.onPlayerStaminaChange(this.player.stamina);
    }

    if (moveVec.lengthSq() > 0) {
      moveVec.normalize();
      // Rotate player to face movement
      const angle = Math.atan2(moveVec.x, moveVec.z);
      // Smooth rotation
      const currentAngle = this.player.mesh.rotation.y;
      
      // Handle wrap around smoothly
      let diff = angle - currentAngle;
      while (diff < -Math.PI) diff += Math.PI * 2;
      while (diff > Math.PI) diff -= Math.PI * 2;
      
      this.player.mesh.rotation.y += diff * dt * 10;
      this.player.facing.copy(moveVec);

      // Apply velocity
      this.player.position.addScaledVector(moveVec, speed * dt);
      
      // Simple room boundary collision
      this.player.position.x = THREE.MathUtils.clamp(this.player.position.x, -28, 28);
      this.player.position.z = THREE.MathUtils.clamp(this.player.position.z, -28, 28);
    }
    
    this.animateCharacter(this.player.mesh, moveVec.lengthSq(), this.isAttacking, dt);
  }

  private executePlayerShockwave() {
      this.isAttacking = true;
      this.attackCooldown = 0.8;
      this.playSoundEffect('punch'); // maybe specific sound
      this.addScreenShake(1.5);
      
      const geo = new THREE.TorusGeometry(1, 0.2, 16, 64);
      const mat = new THREE.MeshBasicMaterial({ color: 0x00ffff, transparent: true, opacity: 0.8 });
      const ring = new THREE.Mesh(geo, mat);
      ring.rotation.x = Math.PI / 2;
      ring.position.copy(this.player.position);
      ring.position.y = 0.5;
      this.scene.add(ring);
      
      this.activeShockwaves.push({ mesh: ring, expiresAt: this.clock.elapsedTime + 0.4, startRadius: 1, maxRadius: 6 });

      // Hit logic
      for (const npc of this.npcs) {
          if (npc.hp > 0 && npc.position.distanceTo(this.player.position) < 6) {
              const damage = Math.floor(Math.random() * 10) + 30;
              npc.hp -= damage;
              npc.isHostile = true;
              this.onNpcHealthChange(npc.id, npc.hp);
              this.onDamageText(damage, npc.position.clone().add(new THREE.Vector3(0, 1.5, 0)), true);
              
              // Pushback a lot
              const dir = new THREE.Vector3().subVectors(npc.position, this.player.position).normalize();
              dir.y = 0;
              npc.position.addScaledVector(dir, 4.0);
              
              npc.healthBar.visible = true;
              const fg = npc.healthBar.children[1] as THREE.Mesh;
              fg.scale.x = Math.max(0, npc.hp / npc.maxHp);
              
              this.flashRed(npc.mesh);
              if (npc.hp <= 0) {
                  this.killNPC(npc);
                  npc.healthBar.visible = false;
              }
          }
      }
      setTimeout(() => { this.isAttacking = false; }, 500);
  }

  private executePlayerAttack(type: 'punch' | 'kick') {
    this.isAttacking = true;
    this.attackCooldown = 0.5;
    
    this.playSoundEffect('punch');

    // Create hitbox visual
    const hitGeo = new THREE.BoxGeometry(1.5, 1, 1.5);
    const hitMat = new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.5, depthTest: false });
    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    
    // Position hitbox in front of player
    const hitPos = this.player.position.clone().addScaledVector(this.player.facing, 1.2);
    hitPos.y = 1;
    hitMesh.position.copy(hitPos);
    this.scene.add(hitMesh);
    
    this.activeHitboxes.push({ mesh: hitMesh, expiresAt: this.clock.elapsedTime + 0.15 });

    // Detect hits
    for (const npc of this.npcs) {
      if (npc.hp > 0 && npc.position.distanceTo(hitPos) < ATTACK_RANGE) {
        const damage = Math.floor(Math.random() * 5) + 15;
        npc.hp -= damage;
        npc.isHostile = true; // Instantly hostile on hit
        this.onNpcHealthChange(npc.id, npc.hp);
        
        // Pushback effect
        npc.position.addScaledVector(this.player.facing, 1.0);
        this.addScreenShake(0.3);
        this.playSoundEffect('pain');
        
        // Show damage text
        this.onDamageText(damage, npc.position.clone().add(new THREE.Vector3(0, 1.5, 0)), damage > 18);
        
        // Update health bar
        npc.healthBar.visible = true;
        const fg = npc.healthBar.children[1] as THREE.Mesh;
        const hpPercent = Math.max(0, npc.hp / npc.maxHp);
        fg.scale.x = hpPercent;
        
        // Flash NPC red
        this.flashRed(npc.mesh);
        
        if (npc.hp <= 0) {
            this.killNPC(npc);
            npc.healthBar.visible = false;
        }
      }
    }

    // Reset attack state shortly
    setTimeout(() => { this.isAttacking = false; }, 200);
  }

  private flashRed(meshGroup: THREE.Group) {
      meshGroup.children.forEach(child => {
          if (child instanceof THREE.Mesh && child.material) {
              const mat = child.material as THREE.MeshStandardMaterial;
              const origColor = mat.color.getHex();
              mat.color.setHex(0xff0000);
              setTimeout(() => {
                  mat.color.setHex(origColor);
              }, 150);
          }
      });
  }

  private createEnrageEffect(pos: THREE.Vector3) {
      const geo = new THREE.SphereGeometry(1, 16, 16);
      const mat = new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.8, wireframe: true });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(pos);
      mesh.position.y = 1;
      this.scene.add(mesh);
      
      this.activeShockwaves.push({ mesh, expiresAt: this.clock.elapsedTime + 0.3, startRadius: 1, maxRadius: 3 });
  }

  private updateNPCs(dt: number) {
    const time = this.clock.elapsedTime;
    
    for (const npc of this.npcs) {
      if (npc.hp <= 0) continue;

      let speed = 0;
      let isAttacking = false;
      
      // Enrage !
      if (npc.hp < npc.maxHp * 0.5 && !npc.isEnraged) {
          npc.isEnraged = true;
          npc.mesh.scale.set(1.3, 1.3, 1.3);
          
          npc.mesh.userData.baseColor = 0xaa0000;
          // Make material emissive red
          npc.mesh.children.forEach(child => {
              if (child instanceof THREE.Mesh && child.material) {
                  const mat = child.material as THREE.MeshStandardMaterial;
                  mat.emissive = new THREE.Color(0xaa0000);
                  mat.emissiveIntensity = 0.5;
              }
          });
          
          // Enrage effect
          this.createEnrageEffect(npc.position);
      }
      
      // Orient healthbar to camera
      if (npc.healthBar.visible) {
          npc.healthBar.quaternion.copy(this.camera.quaternion);
      }

      if (npc.isHostile && this.player.hp > 0) {
        npc.healthBar.visible = true; // Always show health if fighting

        const dist = npc.position.distanceTo(this.player.position);
        const dir = new THREE.Vector3().subVectors(this.player.position, npc.position);
        dir.y = 0;
        dir.normalize();

        // Face player (smoothly)
        const angle = Math.atan2(dir.x, dir.z);
        
        let diff = angle - npc.mesh.rotation.y;
        while (diff < -Math.PI) diff += Math.PI * 2;
        while (diff > Math.PI) diff -= Math.PI * 2;
        npc.mesh.rotation.y += diff * dt * 5;

        if (dist > 1.8) {
          // Chase
          npc.position.addScaledVector(dir, NPC_FOLLOW_SPEED * dt);
          speed = NPC_FOLLOW_SPEED;
        } else if (time > npc.nextAttackTime) {
          // Attack!
          this.executeNPCAttack(npc, dir, time);
          isAttacking = true;
        } else if (time > npc.nextAttackTime - 0.2) {
            // About to attack, show windup
            isAttacking = true;
        }
      } else if (!npc.isHostile) {
          // Wander logic
          npc.wanderTimer -= dt;
          if (npc.wanderTimer <= 0) {
              npc.wanderTimer = Math.random() * 4 + 2; // 2-6s between state changes
              if (Math.random() > 0.5) {
                  // Pick new direction
                  npc.wanderDir.set(Math.random() - 0.5, 0, Math.random() - 0.5).normalize();
              } else {
                  // Stop
                  npc.wanderDir.set(0, 0, 0);
              }
          }

          if (npc.wanderDir.lengthSq() > 0.1) {
              speed = NPC_WANDER_SPEED;
              npc.position.addScaledVector(npc.wanderDir, NPC_WANDER_SPEED * dt);
              
              // Bounds check
              if (npc.position.x < -20 || npc.position.x > 20 || npc.position.z < -20 || npc.position.z > 20) {
                  npc.wanderDir.multiplyScalar(-1);
              }
              
              // Face direction
              const angle = Math.atan2(npc.wanderDir.x, npc.wanderDir.z);
              let diff = angle - npc.mesh.rotation.y;
              while (diff < -Math.PI) diff += Math.PI * 2;
              while (diff > Math.PI) diff -= Math.PI * 2;
              npc.mesh.rotation.y += diff * dt * 3;
          }
      }
      
      this.animateCharacter(npc.mesh, speed, isAttacking, dt);
    }
  }

  private executeNPCAttack(npc: NPCState, dir: THREE.Vector3, time: number) {
    npc.nextAttackTime = time + 1.2; // 1.2s cooldown
    
    this.playSoundEffect('punch');

    // Create hitbox visual
    const hitGeo = new THREE.BoxGeometry(1.2, 1, 1.2);
    const hitMat = new THREE.MeshBasicMaterial({ color: 0xff8800, transparent: true, opacity: 0.5, depthTest: false });
    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    
    const hitPos = npc.position.clone().addScaledVector(dir, 1.2);
    hitPos.y = 1;
    hitMesh.position.copy(hitPos);
    this.scene.add(hitMesh);
    
    this.activeHitboxes.push({ mesh: hitMesh, expiresAt: this.clock.elapsedTime + 0.15 });

    // Check player hit
    if (this.player.position.distanceTo(hitPos) < ATTACK_RANGE) {
      
      let baseDamage = Math.floor(Math.random() * 5) + 12;
      if (npc.isEnraged) baseDamage = Math.floor(baseDamage * 1.8);
      
      let actualDamage = baseDamage;
      
      if (this.player.isBlocking) {
          // Block mitigates 80% damage, but drains stamina
          actualDamage = Math.floor(baseDamage * 0.2);
          this.player.stamina = Math.max(0, this.player.stamina - baseDamage);
          this.onPlayerStaminaChange(this.player.stamina);
          this.onDamageText(actualDamage, this.player.position.clone().add(new THREE.Vector3(0, 1.5, 0)), false);
          this.playSoundEffect('punch'); // thud
      } else {
          actualDamage = baseDamage;
          this.addScreenShake(0.6); // Bigger shake when player gets hit
          this.playSoundEffect('pain');
          this.triggerHitFlash();
          // Pushback player
          this.player.position.addScaledVector(dir, 1.5);
          this.onDamageText(actualDamage, this.player.position.clone().add(new THREE.Vector3(0, 1.5, 0)), true);
      }
      
      this.player.hp -= actualDamage;
      this.onPlayerHealthChange(this.player.hp);
    }
  }

  private updateHitboxes(dt: number) {
    const time = this.clock.elapsedTime;
    for (let i = this.activeHitboxes.length - 1; i >= 0; i--) {
      const hb = this.activeHitboxes[i];
      if (time > hb.expiresAt) {
        this.scene.remove(hb.mesh);
        hb.mesh.geometry.dispose();
        (hb.mesh.material as THREE.Material).dispose();
        this.activeHitboxes.splice(i, 1);
      }
    }
  }

  private updateShockwaves(dt: number) {
    const time = this.clock.elapsedTime;
    for (let i = this.activeShockwaves.length - 1; i >= 0; i--) {
      const sw = this.activeShockwaves[i];
      if (time > sw.expiresAt) {
        this.scene.remove(sw.mesh);
        sw.mesh.geometry.dispose();
        (sw.mesh.material as THREE.Material).dispose();
        this.activeShockwaves.splice(i, 1);
      } else {
        const remaining = sw.expiresAt - time;
        const total = 0.4; // rough approx, maybe pass it in or infer
        const progress = 1 - (remaining / total);
        const radius = THREE.MathUtils.lerp(sw.startRadius, sw.maxRadius, progress);
        sw.mesh.scale.set(radius, radius, radius);
        if (sw.mesh.material instanceof THREE.Material) {
            sw.mesh.material.opacity = 0.8 * (1 - progress);
        }
      }
    }
  }

  private checkInteractions() {
    if (this.player.hp <= 0) {
      if (this.currentInteractableNpc) {
        this.currentInteractableNpc = null;
        this.onInteractPrompt(null);
      }
      return;
    }

    let nearest: NPCState | null = null;
    let minDist = INTERACT_DIST;

    for (const npc of this.npcs) {
      if (npc.hp <= 0 || npc.isHostile) continue;
      const d = npc.position.distanceTo(this.player.position);
      if (d < minDist) {
        minDist = d;
        nearest = npc;
      }
    }

    if (this.currentInteractableNpc !== nearest) {
      this.currentInteractableNpc = nearest;
      this.onInteractPrompt(nearest);
    }
  }

  private killNPC(npc: NPCState) {
    npc.mesh.rotation.x = -Math.PI / 2; // fall back
    npc.mesh.position.y = 0.5;
  }

  private updateCamera() {
    const targetOffset = new THREE.Vector3(0, 15, 15);
    const targetCamPos = this.player.position.clone().add(targetOffset);
    // Smooth camera follow
    this.camera.position.lerp(targetCamPos, 0.1);
    
    // Apply screen shake
    if (this.shakeIntensity > 0) {
      this.camera.position.x += (Math.random() - 0.5) * this.shakeIntensity;
      this.camera.position.y += (Math.random() - 0.5) * this.shakeIntensity;
      this.camera.position.z += (Math.random() - 0.5) * this.shakeIntensity;
      this.shakeIntensity *= 0.85; // Decay
      if (this.shakeIntensity < 0.01) this.shakeIntensity = 0;
    }
    
    // Always look at the player
    this.camera.lookAt(this.player.position);
  }

  public getScreenPos(worldPos: THREE.Vector3): { x: number, y: number } | null {
    const pos = worldPos.clone();
    pos.project(this.camera);

    // If behind camera, don't show
    if (pos.z > 1) return null;

    const widthHalf = this.renderer.domElement.clientWidth / 2;
    const heightHalf = this.renderer.domElement.clientHeight / 2;

    return {
      x: (pos.x * widthHalf) + widthHalf,
      y: -(pos.y * heightHalf) + heightHalf
    };
  }

  public dispose() {
    cancelAnimationFrame(this.animFrameId);
    this.renderer.dispose();
    this.renderer.domElement.remove();
    if (this.hitFlashOverlay) {
        this.hitFlashOverlay.remove();
    }
  }
}
